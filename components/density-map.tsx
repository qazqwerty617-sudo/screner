"use client"

import { useMemo, useRef, useState, useEffect, useCallback } from "react"
import useSWR from "swr"
import type { DensityItem, DensityResponse, Exchange, WallStatus } from "@/lib/density-types"
import { formatNotional, formatUsd, formatPrice, formatRatioPct, formatAge } from "@/lib/density-format"
import { cn } from "@/lib/utils"

const fetcher = (url: string) => fetch(url).then((r) => r.json())

type MarketFilter = "all" | "F" | "S"
type StatusFilter = "all" | WallStatus

interface PlacedChip {
  item: DensityItem
  x: number
  y: number
  w: number
  h: number
}

const CHIP_H = 22
const MIN_RANGE = 0.25
const MAX_RANGE = 5
const RANGE_PRESETS = [0.5, 1, 2, 5] as const
const NOTIONAL_PRESETS = [
  { label: "Любой $", value: 0 },
  { label: "≥$25k", value: 25_000 },
  { label: "≥$100k", value: 100_000 },
  { label: "≥$500k", value: 500_000 },
  { label: "≥$1M", value: 1_000_000 },
  { label: "≥$5M", value: 5_000_000 },
] as const

const EXCHANGES: { id: Exchange; label: string; short: string; color: string }[] = [
  { id: "binance", label: "Binance", short: "BN", color: "#F0B90B" },
  { id: "okx", label: "OKX", short: "OK", color: "#ffffff" },
  { id: "gate", label: "Gate", short: "GT", color: "#2354E6" },
  { id: "bitget", label: "Bitget", short: "BG", color: "#00F0FF" },
  { id: "mexc", label: "MEXC", short: "MX", color: "#1972F5" },
  { id: "bingx", label: "BingX", short: "BX", color: "#2A54FF" },
  { id: "hyperliquid", label: "Hyperliquid", short: "HL", color: "#97FCE4" },
  { id: "aster", label: "AsterDex", short: "AS", color: "#F7A600" },
]

const EX_MAP = new Map(EXCHANGES.map((e) => [e.id, e]))

const STATUS_META: Record<WallStatus, { label: string; cls: string }> = {
  new: { label: "Новая", cls: "text-muted-foreground" },
  confirmed: { label: "Подтверждена", cls: "text-[var(--map-bid-strong)]" },
  being_eaten: { label: "Едят", cls: "text-[var(--map-highlight)]" },
  spoofed: { label: "Спуф", cls: "text-[var(--map-ask-strong)]" },
}

function chipWidth(item: DensityItem): number {
  const label = `${item.base} ${formatNotional(item.notional)}`
  return 58 + label.length * 6.8
}

/**
 * Границы колонок по суточному объёму монеты:
 * Малые < $10M, Средние $10M–$150M, Большие > $150M.
 * Внутри колонки позиция — лог-шкала объёма в границах её тира.
 */
const TIER_SMALL_MAX = 10_000_000
const TIER_MID_MAX = 150_000_000
const TIER_LOG_FLOOR = Math.log10(100_000) // нижняя граница «малых» для шкалы

function tierXNorm(volume24h: number): number {
  const lv = Math.log10(Math.max(volume24h, 100_000))
  const sMax = Math.log10(TIER_SMALL_MAX)
  const mMax = Math.log10(TIER_MID_MAX)
  if (volume24h < TIER_SMALL_MAX) {
    // Колонка 1: [0, 1/3)
    return ((lv - TIER_LOG_FLOOR) / Math.max(sMax - TIER_LOG_FLOOR, 0.001)) / 3
  }
  if (volume24h < TIER_MID_MAX) {
    // Колонка 2: [1/3, 2/3)
    return 1 / 3 + ((lv - sMax) / Math.max(mMax - sMax, 0.001)) / 3
  }
  // Колонка 3: [2/3, 1] — потолок шкалы $20B
  const lMax = Math.log10(20_000_000_000)
  return 2 / 3 + Math.min((lv - mMax) / Math.max(lMax - mMax, 0.001), 1) / 3
}

/** Раскладка чипов: сильнейшие по скору размещаются первыми */
function layoutChips(
  items: DensityItem[],
  width: number,
  height: number,
  rangePct: number,
): PlacedChip[] {
  const placed: PlacedChip[] = []
  const half = height / 2
  const sorted = [...items].sort((a, b) => b.score - a.score)

  for (const item of sorted) {
    if (item.distPct > rangePct) continue
    const xNorm = tierXNorm(item.volume24h)
    const w = chipWidth(item)
    const x = 8 + xNorm * Math.max(width - w - 24, 1)
    const yOffset = (item.distPct / rangePct) * (half - CHIP_H - 6)
    let y = item.side === "ask" ? half - CHIP_H - yOffset : half + yOffset

    const dir = item.side === "ask" ? -1 : 1
    let tries = 0
    while (
      tries < 40 &&
      placed.some((p) => x < p.x + p.w + 4 && x + w + 4 > p.x && y < p.y + p.h + 2 && y + CHIP_H + 2 > p.y)
    ) {
      y += dir * (CHIP_H + 3)
      tries++
    }
    if (y < 2 || y > height - CHIP_H - 2) continue

    placed.push({ item, x, y, w, h: CHIP_H })
  }
  return placed
}

function GridLines({ rangePct }: { rangePct: number }) {
  const step = rangePct <= 0.5 ? 0.1 : rangePct <= 1 ? 0.2 : rangePct <= 2.5 ? 0.5 : 1
  const lines: { pct: number; top: number }[] = []
  for (let p = step; p <= rangePct + 1e-9; p += step) {
    lines.push({ pct: p, top: 50 - (p / rangePct) * 50 })
    lines.push({ pct: p, top: 50 + (p / rangePct) * 50 })
  }
  return (
    <>
      <div className="absolute left-0 right-0 top-1/2 z-10 h-px bg-[var(--map-midline)]" />
      <span className="absolute left-1 top-1/2 z-10 -translate-y-1/2 font-mono text-[10px] text-[var(--map-axis)]">
        0.00%
      </span>
      {lines.map((l, i) => (
        <div key={i} className="absolute left-0 right-0 h-px bg-[var(--map-gridline)]" style={{ top: `${l.top}%` }}>
          <span className="absolute left-1 -top-2 font-mono text-[10px] text-[var(--map-axis)]">
            {l.pct.toFixed(2)}%
          </span>
        </div>
      ))}
    </>
  )
}

function ExchangeBadge({ exchange }: { exchange: Exchange }) {
  const meta = EX_MAP.get(exchange)
  if (!meta) return null
  return (
    <span
      className="flex h-3.5 items-center rounded-[2px] bg-[var(--map-chip-hover)] px-0.5 text-[8px] font-bold leading-none"
      style={{ color: meta.color }}
      title={meta.label}
    >
      {meta.short}
    </span>
  )
}

function StatusDot({ status }: { status: WallStatus }) {
  if (status === "being_eaten")
    return <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-[var(--map-highlight)]" title="Стену едят" />
  if (status === "spoofed")
    return <span className="size-1.5 shrink-0 rounded-full bg-[var(--map-ask-strong)]" title="Спуф" />
  if (status === "confirmed")
    return <span className="size-1.5 shrink-0 rounded-full bg-[var(--map-bid-strong)]" title="Подтверждена" />
  return <span className="size-1.5 shrink-0 rounded-full bg-[var(--map-chip-muted)]/50" title="Новая" />
}

function Chip({ chip, onHover }: { chip: PlacedChip; onHover: (c: PlacedChip | null) => void }) {
  const { item } = chip
  const strong = item.score >= 70
  return (
    <button
      type="button"
      className={cn(
        "absolute z-20 flex cursor-pointer items-center gap-1 rounded-sm border px-1.5 font-mono text-[11px] leading-none transition-colors",
        "border-[var(--map-chip-border)] bg-[var(--map-chip)] text-[var(--map-chip-fg)] hover:border-[var(--map-chip-border-hover)] hover:bg-[var(--map-chip-hover)]",
        strong && (item.side === "ask" ? "border-[var(--map-ask-strong)]" : "border-[var(--map-bid-strong)]"),
        item.status === "spoofed" && "opacity-50",
      )}
      style={{ left: chip.x, top: chip.y, height: chip.h }}
      onMouseEnter={() => onHover(chip)}
      onMouseLeave={() => onHover(null)}
      onFocus={() => onHover(chip)}
      onBlur={() => onHover(null)}
      aria-label={`${item.base}, ${item.side === "ask" ? "продажа" : "покупка"} ${formatUsd(item.notional)}`}
    >
      <span
        className={cn(
          "flex size-3.5 items-center justify-center rounded-[2px] text-[9px] font-bold",
          item.market === "F"
            ? "bg-[var(--map-fut-badge)] text-[var(--map-fut-badge-fg)]"
            : "bg-[var(--map-spot-badge)] text-[var(--map-spot-badge-fg)]",
        )}
      >
        {item.market}
      </span>
      <ExchangeBadge exchange={item.exchange} />
      <StatusDot status={item.status} />
      <span className={cn("font-semibold", item.status === "spoofed" && "line-through")}>{item.base}</span>
      <span className="text-[var(--map-chip-muted)]">{formatNotional(item.notional)}</span>
    </button>
  )
}

function Tooltip({ chip, containerW, containerH }: { chip: PlacedChip; containerW: number; containerH: number }) {
  const { item } = chip
  const TT_W = 280
  const TT_H = 250 + (item.levels ? item.levels.length * 18 + 30 : 0)
  const flip = chip.x + chip.w + TT_W + 12 > containerW
  const top = Math.min(Math.max(chip.y - 60, 4), Math.max(containerH - TT_H, 4))
  const exMeta = EX_MAP.get(item.exchange)
  const st = STATUS_META[item.status]
  return (
    <div
      className="pointer-events-none absolute z-30 rounded-md border border-[var(--map-chip-border)] bg-[var(--map-tooltip)] p-3 font-mono text-[11px] text-[var(--map-chip-fg)] shadow-lg"
      style={{ left: flip ? chip.x - TT_W - 8 : chip.x + chip.w + 8, top, width: TT_W }}
    >
      <div className="mb-2 flex items-center gap-1.5">
        <ExchangeBadge exchange={item.exchange} />
        <span className="text-sm font-bold">{item.base}</span>
        <span className="text-[var(--map-chip-muted)]">
          {exMeta?.label} {item.market === "F" ? "Futures" : "Spot"}
        </span>
        <span
          className={cn(
            "ml-auto rounded-sm px-1.5 py-0.5 text-[10px] font-bold",
            item.side === "ask"
              ? "bg-[var(--map-ask-strong)]/20 text-[var(--map-ask-strong)]"
              : "bg-[var(--map-bid-strong)]/20 text-[var(--map-bid-strong)]",
          )}
        >
          {item.side === "ask" ? "ASK" : "BID"}
        </span>
      </div>

      <div className="mb-2 flex items-center justify-between rounded-sm bg-[var(--map-chip-hover)] px-2 py-1.5">
        <span className={cn("font-bold", st.cls)}>{st.label}</span>
      </div>

      <dl className="flex flex-col gap-1 border-t border-[var(--map-chip-border)] pt-2">
        <div className="flex justify-between">
          <dt className="text-[var(--map-chip-muted)]">Размер</dt>
          <dd className="font-semibold">
            {formatUsd(item.notional)}
            {item.eatenPct > 0 && (
              <span className="text-[var(--map-highlight)]"> (-{item.eatenPct}%)</span>
            )}
          </dd>
        </div>
        <div className="flex justify-between">
          <dt className="text-[var(--map-chip-muted)]">Пик</dt>
          <dd>{formatUsd(item.peakNotional)}</dd>
        </div>
        <div className="flex justify-between">
          <dt className="text-[var(--map-chip-muted)]">Цена уровня</dt>
          <dd>
            {item.levels ? "~" : ""}
            {formatPrice(item.price)}
          </dd>
        </div>
        <div className="flex justify-between">
          <dt className="text-[var(--map-chip-muted)]">До цены</dt>
          <dd>{item.distPct.toFixed(2)}%</dd>
        </div>
        <div className="flex justify-between">
          <dt className="text-[var(--map-chip-muted)]">Объём 24ч</dt>
          <dd>{formatUsd(item.volume24h)}</dd>
        </div>
        <div className="flex justify-between">
          <dt className="text-[var(--map-chip-muted)]">От часового объёма</dt>
          <dd className="font-semibold text-[var(--map-highlight)]">
            {formatRatioPct(item.notional / Math.max(item.hourlyVol, 1))}
          </dd>
        </div>
        <div className="flex justify-between">
          <dt className="text-[var(--map-chip-muted)]">Кратность к медиане</dt>
          <dd>x{item.medianMult}</dd>
        </div>
        <div className="flex justify-between">
          <dt className="text-[var(--map-chip-muted)]">Возраст</dt>
          <dd>{formatAge(item.ageSec)}</dd>
        </div>
        <div className="flex justify-between">
          <dt className="text-[var(--map-chip-muted)]">Скан</dt>
          <dd>{item.staleSec}с назад</dd>
        </div>
      </dl>

      {item.levels && (
        <div className="mt-2 border-t border-[var(--map-chip-border)] pt-2">
          <div className="mb-1 text-[var(--map-chip-muted)]">
            Кластер из {item.levels.length} уровней:
          </div>
          <ul className="flex flex-col gap-0.5">
            {item.levels.map((lv) => (
              <li key={lv.price} className="flex justify-between">
                <span
                  className={cn(
                    lv.status === "spoofed" && "line-through opacity-60",
                    lv.status === "being_eaten" && "text-[var(--map-highlight)]",
                  )}
                >
                  {formatPrice(lv.price)}
                </span>
                <span className="font-semibold">{formatNotional(lv.notional)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}

export function DensityMap() {
  const { data, isLoading } = useSWR<DensityResponse>("/api/densities", fetcher, {
    refreshInterval: 5_000,
    revalidateOnFocus: false,
  })

  const [market, setMarket] = useState<MarketFilter>("all")
  const [activeExchanges, setActiveExchanges] = useState<Set<Exchange>>(new Set(EXCHANGES.map((e) => e.id)))
  const [rangePct, setRangePct] = useState<number>(2)
  const [minMult, setMinMult] = useState<number>(8)
  const [minNotional, setMinNotional] = useState<number>(0)
  const [status, setStatus] = useState<StatusFilter>("all")
  const [search, setSearch] = useState("")
  const [hovered, setHovered] = useState<PlacedChip | null>(null)

  const containerRef = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState({ w: 0, h: 0 })

  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    const ro = new ResizeObserver((entries) => {
      const r = entries[0].contentRect
      setSize({ w: r.width, h: r.height })
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // Зум колёсиком мыши
  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      setRangePct((prev) => {
        const factor = e.deltaY > 0 ? 1.18 : 1 / 1.18
        return Math.min(MAX_RANGE, Math.max(MIN_RANGE, Number((prev * factor).toFixed(2))))
      })
    }
    el.addEventListener("wheel", onWheel, { passive: false })
    return () => el.removeEventListener("wheel", onWheel)
  }, [])

  const toggleExchange = useCallback((id: Exchange) => {
    setActiveExchanges((prev) => {
      const next = new Set(prev)
      if (next.has(id)) {
        if (next.size === 1) return new Set(EXCHANGES.map((e) => e.id)) // последний клик — сброс на все
        next.delete(id)
      } else {
        next.add(id)
      }
      return next
    })
  }, [])

  const soloExchange = useCallback((id: Exchange) => {
    setActiveExchanges(new Set([id]))
  }, [])

  const filtered = useMemo(() => {
    if (!data) return []
    const q = search.trim().toUpperCase()
    return data.items.filter((it) => {
      if (market !== "all" && it.market !== market) return false
      if (!activeExchanges.has(it.exchange)) return false
      if (it.medianMult < minMult) return false
      if (it.notional < minNotional) return false
      if (status !== "all" && it.status !== status) return false
      if (q && !it.base.includes(q)) return false
      return true
    })
  }, [data, market, activeExchanges, minMult, minNotional, status, search])

  const chips = useMemo(() => {
    if (!data || size.w === 0) return []
    return layoutChips(filtered, size.w, size.h, rangePct)
  }, [filtered, size, rangePct, data])

  const onHover = useCallback((c: PlacedChip | null) => setHovered(c), [])

  const zoomBtn = (dir: 1 | -1) =>
    setRangePct((prev) => {
      const factor = dir > 0 ? 1.25 : 1 / 1.25
      return Math.min(MAX_RANGE, Math.max(MIN_RANGE, Number((prev * factor).toFixed(2))))
    })

  return (
    <div className="flex h-dvh flex-col bg-background">
      <header className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-border px-3 py-2">
        <div className="flex items-center gap-1.5 mr-1 select-none">
          <svg className="shrink-0" width="18" height="18" viewBox="0 0 18 18" fill="none">
            <path d="M3 13L7 7L11 10L15 4" stroke="url(#tg-header)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
            <circle cx="15" cy="4" r="2" fill="#ffb300"/>
            <defs>
              <linearGradient id="tg-header" x1="3" y1="13" x2="15" y2="4">
                <stop stopColor="#ffb300"/>
                <stop offset={1} stopColor="#8b5cf6"/>
              </linearGradient>
            </defs>
          </svg>
          <span className="font-sans text-xs font-semibold tracking-wide text-muted-foreground">
            Crypto<b className="text-[#ffb300] font-bold">Scalp</b>
          </span>
        </div>

        <div className="flex items-center rounded-md border border-border bg-background p-0.5 mr-2">
          <button
            type="button"
            className="px-2.5 py-1 font-mono text-[10px] font-semibold bg-secondary text-foreground rounded-sm"
          >
            Карта
          </button>
          <a
            href="/screener/index.html"
            className="px-2.5 py-1 font-mono text-[10px] font-semibold text-muted-foreground hover:text-foreground transition-colors rounded-sm"
          >
            Скринер
          </a>
        </div>

        {/* Рынок */}
        <div className="flex items-center rounded-md border border-border">
          {(["all", "F", "S"] as const).map((m) => (
            <button
              key={m}
              type="button"
              onClick={() => setMarket(m)}
              className={cn(
                "px-2.5 py-1 font-mono text-xs transition-colors first:rounded-l-md last:rounded-r-md",
                market === m ? "bg-secondary text-foreground" : "text-muted-foreground hover:text-foreground",
              )}
              aria-pressed={market === m}
            >
              {m === "all" ? "All" : m}
            </button>
          ))}
        </div>

        {/* Биржи: клик — вкл/выкл, двойной клик — соло */}
        <div className="flex items-center rounded-md border border-border">
          {EXCHANGES.map((ex) => {
            const active = activeExchanges.has(ex.id)
            return (
              <button
                key={ex.id}
                type="button"
                onClick={() => toggleExchange(ex.id)}
                onDoubleClick={() => soloExchange(ex.id)}
                className={cn(
                  "px-1.5 py-1 font-mono text-[11px] font-bold transition-colors first:rounded-l-md last:rounded-r-md",
                  active ? "bg-secondary" : "opacity-35 hover:opacity-70",
                )}
                style={{ color: ex.color }}
                aria-pressed={active}
                title={`${ex.label} — клик вкл/выкл, двойной клик — только эта биржа`}
              >
                {ex.short}
              </button>
            )
          })}
        </div>

        {/* Статус */}
        <div className="flex items-center rounded-md border border-border">
          {(
            [
              ["all", "Все"],
              ["confirmed", "Подтв."],
              ["being_eaten", "Едят"],
              ["spoofed", "Спуф"],
              ["new", "Новые"],
            ] as [StatusFilter, string][]
          ).map(([s, label]) => (
            <button
              key={s}
              type="button"
              onClick={() => setStatus(s)}
              className={cn(
                "px-2 py-1 font-mono text-xs transition-colors first:rounded-l-md last:rounded-r-md",
                status === s ? "bg-secondary text-foreground" : "text-muted-foreground hover:text-foreground",
              )}
              aria-pressed={status === s}
            >
              {label}
            </button>
          ))}
        </div>

        {/* Мин. размер $ */}
        <select
          value={minNotional}
          onChange={(e) => setMinNotional(Number(e.target.value))}
          className="rounded-md border border-border bg-transparent px-2 py-1 font-mono text-xs text-foreground focus:outline-none focus:ring-1 focus:ring-ring"
          aria-label="Минимальный размер плотности"
        >
          {NOTIONAL_PRESETS.map((p) => (
            <option key={p.value} value={p.value} className="bg-popover text-popover-foreground">
              {p.label}
            </option>
          ))}
        </select>

        {/* Мин. кратность к медиане стакана */}
        <label className="flex items-center gap-2 font-mono text-xs text-muted-foreground">
          Сила
          <input
            type="range"
            min={8}
            max={100}
            step={4}
            value={minMult}
            onChange={(e) => setMinMult(Number(e.target.value))}
            className="h-1 w-24 accent-[var(--map-highlight)]"
          />
          <span className="w-8 text-foreground">x{minMult}</span>
        </label>

        <input
          type="search"
          placeholder="Тикер..."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="w-24 rounded-md border border-border bg-transparent px-2 py-1 font-mono text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring"
        />

        {/* Зум */}
        <div className="flex items-center gap-1">
          <div className="flex items-center rounded-md border border-border">
            <button
              type="button"
              onClick={() => zoomBtn(-1)}
              className="rounded-l-md px-2 py-1 font-mono text-xs text-muted-foreground transition-colors hover:text-foreground"
              aria-label="Приблизить"
            >
              +
            </button>
            <span className="border-x border-border px-2 py-1 font-mono text-xs text-foreground">
              ±{rangePct.toFixed(2).replace(/\.?0+$/, "")}%
            </span>
            <button
              type="button"
              onClick={() => zoomBtn(1)}
              className="rounded-r-md px-2 py-1 font-mono text-xs text-muted-foreground transition-colors hover:text-foreground"
              aria-label="Отдалить"
            >
              −
            </button>
          </div>
          <div className="flex items-center rounded-md border border-border">
            {RANGE_PRESETS.map((r) => (
              <button
                key={r}
                type="button"
                onClick={() => setRangePct(r)}
                className={cn(
                  "px-1.5 py-1 font-mono text-[11px] transition-colors first:rounded-l-md last:rounded-r-md",
                  rangePct === r ? "bg-secondary text-foreground" : "text-muted-foreground hover:text-foreground",
                )}
                aria-pressed={rangePct === r}
              >
                {r}
              </button>
            ))}
          </div>
        </div>

        {/* Статистика движка */}
        <div className="ml-auto flex items-center gap-3 font-mono text-[11px] text-muted-foreground">
          <span title="Показано плотностей / всего в реестре">
            {chips.length}/{data?.stats.wallsTracked ?? 0} стен
          </span>
          <span title="Монет под наблюдением">{data?.stats.symbolsTracked ?? 0} монет</span>
          <span title="Сканов стаканов в минуту">{data?.stats.scansPerMin ?? 0} скан/мин</span>
          <span
            className={cn(
              "size-1.5 rounded-full",
              isLoading ? "animate-pulse bg-[var(--map-highlight)]" : "bg-[var(--map-bid-strong)]",
            )}
          />
        </div>
      </header>

      <div className="grid grid-cols-3 border-b border-border font-mono text-[11px] text-muted-foreground">
        <span className="border-r border-border py-1 text-center">{"Малые < $10M"}</span>
        <span className="border-r border-border py-1 text-center">{"Средние $10M–$150M"}</span>
        <span className="py-1 text-center">{"Большие > $150M"}</span>
      </div>

      <div ref={containerRef} className="relative flex-1 overflow-hidden" aria-label="Карта плотностей, зум колёсиком">
        <div className="absolute inset-x-0 top-0 h-1/2 bg-[var(--map-ask-zone)]" />
        <div className="absolute inset-x-0 bottom-0 h-1/2 bg-[var(--map-bid-zone)]" />
        <div className="absolute bottom-0 top-0 z-10 w-px bg-[var(--map-gridline)]" style={{ left: "33.33%" }} />
        <div className="absolute bottom-0 top-0 z-10 w-px bg-[var(--map-gridline)]" style={{ left: "66.66%" }} />
        <div className="absolute inset-y-0 left-1/3 w-px bg-[var(--map-gridline)]" />
        <div className="absolute inset-y-0 left-2/3 w-px bg-[var(--map-gridline)]" />

        <GridLines rangePct={rangePct} />

        {isLoading && !data && (
          <div className="absolute inset-0 z-40 flex items-center justify-center">
            <p className="animate-pulse font-mono text-sm text-muted-foreground">
              Запускаю сканер 8 бирж — первые стены появятся через ~20 секунд...
            </p>
          </div>
        )}

        {data && !isLoading && chips.length === 0 && (
          <div className="absolute inset-0 z-40 flex items-center justify-center">
            <p className="font-mono text-sm text-muted-foreground">
              {data.items.length === 0
                ? "Сканер прогревается, стены накапливаются..."
                : "Под фильтры ничего не попало — ослабь скор или фильтры"}
            </p>
          </div>
        )}

        {chips.map((chip) => (
          <Chip key={chip.item.id} chip={chip} onHover={onHover} />
        ))}

        {hovered && <Tooltip chip={hovered} containerW={size.w} containerH={size.h} />}
      </div>
    </div>
  )
}
