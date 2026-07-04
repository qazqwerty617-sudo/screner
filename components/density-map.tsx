"use client"

import { useMemo, useRef, useState, useEffect, useCallback } from "react"
import useSWR from "swr"
import type { DensityItem, DensityResponse } from "@/lib/density-types"
import { formatNotional, formatUsd, formatPrice, formatRatioPct } from "@/lib/density-format"
import { cn } from "@/lib/utils"

const fetcher = (url: string) => fetch(url).then((r) => r.json())

type MarketFilter = "all" | "F" | "S"

interface PlacedChip {
  item: DensityItem
  x: number // px
  y: number // px
  w: number
  h: number
}

const CHIP_H = 22

function chipWidth(item: DensityItem): number {
  const label = `${item.base} ${formatNotional(item.notional)}`
  return 44 + label.length * 7.2
}

/** Раскладка чипов с разруливанием пересечений: сильные плотности размещаются первыми */
function layoutChips(
  items: DensityItem[],
  width: number,
  height: number,
  rangePct: number,
  volLogMin: number,
  volLogMax: number,
): PlacedChip[] {
  const placed: PlacedChip[] = []
  const logSpan = Math.max(volLogMax - volLogMin, 0.001)
  const half = height / 2
  const sorted = [...items].sort((a, b) => b.ratio - a.ratio)

  for (const item of sorted) {
    if (item.distPct > rangePct) continue
    const xNorm = (Math.log10(item.volume24h) - volLogMin) / logSpan
    const w = chipWidth(item)
    const x = 8 + xNorm * Math.max(width - w - 24, 1)
    const yOffset = (item.distPct / rangePct) * (half - CHIP_H - 6)
    let y = item.side === "ask" ? half - CHIP_H / 2 - yOffset - CHIP_H / 2 : half - CHIP_H / 2 + yOffset + CHIP_H / 2

    // Разруливаем пересечения: сдвигаем по вертикали в сторону "от цены"
    const dir = item.side === "ask" ? -1 : 1
    let tries = 0
    while (
      tries < 30 &&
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
  const step = rangePct <= 0.3 ? 0.05 : rangePct <= 0.8 ? 0.1 : rangePct <= 1.8 ? 0.2 : rangePct <= 3.5 ? 0.5 : 1.0
  const lines: { pct: number; top: number }[] = []
  for (let p = step; p <= rangePct + 1e-9; p += step) {
    lines.push({ pct: p, top: 50 - (p / rangePct) * 50 })
    lines.push({ pct: p, top: 50 + (p / rangePct) * 50 })
  }
  return (
    <>
      <div className="absolute left-0 right-0 top-1/2 z-10 h-px bg-[var(--map-midline)]" />
      <span className="absolute left-1 top-1/2 z-10 -translate-y-1/2 font-mono text-[10px] text-[var(--map-axis)] bg-background/50 px-1 rounded">
        0.00%
      </span>
      {lines.map((l, i) => (
        <div key={i} className="absolute left-0 right-0 h-px bg-[var(--map-gridline)]" style={{ top: `${l.top}%` }}>
          <span className="absolute left-1 -top-2 font-mono text-[10px] text-[var(--map-axis)] bg-background/50 px-1 rounded">
            {l.pct.toFixed(2)}%
          </span>
        </div>
      ))}
    </>
  )
}

function ExchangeMark({ exchange }: { exchange: DensityItem["exchange"] }) {
  if (exchange === "binance") {
    return (
      <svg viewBox="0 0 24 24" className="size-3 shrink-0 fill-[var(--map-binance)]" aria-hidden="true">
        <title>Binance</title>
        <path d="M12 2 6.5 7.5 8.6 9.6 12 6.2l3.4 3.4 2.1-2.1L12 2Zm-7.9 7.9L2 12l2.1 2.1L6.2 12 4.1 9.9Zm15.8 0L17.8 12l2.1 2.1L22 12l-2.1-2.1ZM12 9.9 9.9 12l2.1 2.1 2.1-2.1L12 9.9Zm-3.4 4.5-2.1 2.1L12 22l5.5-5.5-2.1-2.1L12 17.8l-3.4-3.4Z" />
      </svg>
    )
  }
  if (exchange === "okx") {
    return (
      <svg viewBox="0 0 24 24" className="size-3 shrink-0 fill-white" aria-hidden="true">
        <title>OKX</title>
        <path d="M3 3h6v6H3V3Zm12 0h6v6h-6V3ZM9 9h6v6H9V9ZM3 15h6v6H3v-6Zm12 0h6v6h-6v-6Z" />
      </svg>
    )
  }
  if (exchange === "bybit") {
    return (
      <svg viewBox="0 0 24 24" className="size-3 shrink-0 fill-[#f7a600]" aria-hidden="true">
        <title>Bybit</title>
        <path d="M19.5 9.5c.2-.2.5-.2.7 0s.2.5 0 .7l-7.7 7.7c-.2.2-.5.2-.7 0L4.1 10.2c-.2-.2-.2-.5 0-.7s.5-.2.7 0l7.3 7.3 7.4-7.3Z" strokeWidth="1.5" stroke="#f7a600" />
      </svg>
    )
  }
  if (exchange === "hyperliquid") {
    return (
      <svg viewBox="0 0 24 24" className="size-3 shrink-0 fill-[#00ffcc]" aria-hidden="true">
        <title>Hyperliquid</title>
        <path d="M4 4h4v7h8V4h4v16h-4v-7H8v7H4V4Z" />
      </svg>
    )
  }
  if (exchange === "asterdex") {
    return (
      <svg viewBox="0 0 24 24" className="size-3 shrink-0 fill-[#e11d48]" aria-hidden="true">
        <title>AsterDEX</title>
        <path d="M12 .587l3.668 7.431 8.2 1.192-5.934 5.787 1.4 8.168L12 18.896l-7.334 3.857 1.4-8.168L.132 9.21l8.2-1.192L12 .587z" />
      </svg>
    )
  }
  if (exchange === "bingx") {
    return (
      <svg viewBox="0 0 24 24" className="size-3 shrink-0 fill-[#2354e6]" aria-hidden="true">
        <title>BingX</title>
        <path d="M4 4h6v6H4V4Zm10 0h6v6h-6V4ZM4 14h6v6H4v-6Zm10 0h6v6h-6v-6Z" />
      </svg>
    )
  }
  if (exchange === "bitget") {
    return (
      <svg viewBox="0 0 24 24" className="size-3 shrink-0 fill-[#00b4aa]" aria-hidden="true">
        <title>Bitget</title>
        <path d="M4 12l8-8 8 8-8 8-8-8z" />
      </svg>
    )
  }
  if (exchange === "gateio") {
    return (
      <svg viewBox="0 0 24 24" className="size-3 shrink-0 fill-[#17e6a1]" aria-hidden="true">
        <title>Gate.io</title>
        <circle cx="12" cy="12" r="9" stroke="#17e6a1" strokeWidth="2" fill="none" />
        <path d="M12 12h6" stroke="#17e6a1" strokeWidth="2" />
      </svg>
    )
  }
  return null
}

function Chip({ chip, onHover }: { chip: PlacedChip; onHover: (c: PlacedChip | null) => void }) {
  const { item } = chip
  const strong = item.ratio >= 0.01
  return (
    <button
      type="button"
      className={cn(
        "absolute z-20 flex cursor-pointer items-center gap-1 rounded-sm border px-1.5 font-mono text-[11px] leading-none transition-colors",
        "border-[var(--map-chip-border)] bg-[var(--map-chip)] text-[var(--map-chip-fg)] hover:border-[var(--map-chip-border-hover)] hover:bg-[var(--map-chip-hover)]",
        strong && (item.side === "ask" ? "border-[var(--map-ask-strong)]" : "border-[var(--map-bid-strong)]"),
      )}
      style={{ left: chip.x, top: chip.y, height: chip.h }}
      onMouseEnter={() => onHover(chip)}
      onMouseLeave={() => onHover(null)}
      onFocus={() => onHover(chip)}
      onBlur={() => onHover(null)}
      aria-label={`${item.base} ${item.market === "F" ? "фьючерсы" : "спот"}, ${item.side === "ask" ? "продажа" : "покупка"} ${formatUsd(item.notional)}`}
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
      <ExchangeMark exchange={item.exchange} />
      <span className="font-semibold">{item.base}</span>
      <span className="text-[var(--map-chip-muted)]">{formatNotional(item.notional)}</span>
    </button>
  )
}

function Tooltip({ chip, containerW }: { chip: PlacedChip; containerW: number }) {
  const { item } = chip
  const flip = chip.x + chip.w + 240 > containerW
  return (
    <div
      className="pointer-events-none absolute z-30 w-56 rounded-md border border-[var(--map-chip-border)] bg-[var(--map-tooltip)] p-3 font-mono text-[11px] text-[var(--map-chip-fg)] shadow-lg"
      style={{
        left: flip ? chip.x - 236 : chip.x + chip.w + 8,
        top: Math.max(chip.y - 40, 4),
      }}
    >
      <div className="mb-2 flex items-center gap-1.5">
        <ExchangeMark exchange={item.exchange} />
        <span className="text-sm font-bold">{item.base}</span>
        <span className="text-[var(--map-chip-muted)] capitalize">
          {item.exchange} {item.market === "F" ? "Futures" : "Spot"}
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
      <dl className="flex flex-col gap-1">
        <div className="flex justify-between">
          <dt className="text-[var(--map-chip-muted)]">Размер</dt>
          <dd className="font-semibold">{formatUsd(item.notional)}</dd>
        </div>
        <div className="flex justify-between">
          <dt className="text-[var(--map-chip-muted)]">Цена уровня</dt>
          <dd>{formatPrice(item.price)}</dd>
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
          <dt className="text-[var(--map-chip-muted)]">Сила (от объёма)</dt>
          <dd className="font-semibold text-[var(--map-highlight)]">{formatRatioPct(item.ratio)}</dd>
        </div>
      </dl>
    </div>
  )
}

export function DensityMap() {
  const { data, isLoading } = useSWR<DensityResponse>("/api/densities", fetcher, {
    refreshInterval: 20_000,
    revalidateOnFocus: false,
  })

  const [market, setMarket] = useState<MarketFilter>("all")
  const [exchange, setExchange] = useState<"all" | "binance" | "okx" | "bybit" | "hyperliquid" | "asterdex" | "bingx" | "bitget" | "gateio">("all")
  const [rangePct, setRangePct] = useState<number>(1)
  const [minRatioPct, setMinRatioPct] = useState<number>(0.1) // % от дневного объёма
  const [minNotionalUsd, setMinNotionalUsd] = useState<number>(20_000) // Абсолютный размер в USD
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

  // Обработчик зума колесиком мыши
  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    const handleWheel = (e: WheelEvent) => {
      e.preventDefault()
      setRangePct((prev) => {
        // Шаг зума зависит от текущей шкалы
        const step = prev < 0.5 ? 0.05 : prev < 1.5 ? 0.1 : 0.2
        const delta = e.deltaY < 0 ? -step : step
        const next = Number((prev + delta).toFixed(2))
        return Math.max(0.05, Math.min(5.0, next))
      })
    }
    el.addEventListener("wheel", handleWheel, { passive: false })
    return () => el.removeEventListener("wheel", handleWheel)
  }, [])

  const filtered = useMemo(() => {
    if (!data) return []
    const q = search.trim().toUpperCase()
    return data.items.filter((it) => {
      if (market !== "all" && it.market !== market) return false
      if (exchange !== "all" && it.exchange !== exchange) return false
      if (it.ratio * 100 < minRatioPct) return false
      if (it.notional < minNotionalUsd) return false
      if (q && !it.base.includes(q)) return false
      return true
    })
  }, [data, market, exchange, minRatioPct, minNotionalUsd, search])

  const chips = useMemo(() => {
    if (!data || size.w === 0) return []
    return layoutChips(filtered, size.w, size.h, rangePct, data.volLogMin, data.volLogMax)
  }, [filtered, size, rangePct, data])

  const onHover = useCallback((c: PlacedChip | null) => setHovered(c), [])

  return (
    <div className="flex h-[calc(100dvh-2rem)] flex-col bg-background">
      {/* Панель фильтров */}
      <header className="flex flex-wrap items-center gap-3 border-b border-border px-3 py-2">
        <h1 className="mr-2 text-sm font-bold tracking-wide text-foreground">
          КАРТА ПЛОТНОСТЕЙ
        </h1>

        {/* Фильтр Спот/Фьючерсы */}
        <div className="flex items-center rounded-md border border-border">
          {(["all", "F", "S"] as const).map((m) => (
            <button
              key={m}
              type="button"
              onClick={() => setMarket(m)}
              className={cn(
                "px-2 py-0.5 font-mono text-[11px] transition-colors first:rounded-l-md last:rounded-r-md",
                market === m
                  ? "bg-secondary text-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
              aria-pressed={market === m}
            >
              {m === "all" ? "All" : m}
            </button>
          ))}
        </div>

        {/* Выбор биржи */}
        <div className="flex items-center rounded-md border border-border flex-wrap gap-[1px]">
          {(["all", "binance", "okx", "bybit", "hyperliquid", "asterdex", "bingx", "bitget", "gateio"] as const).map((ex) => {
            const labels: Record<string, string> = { all: "Все", binance: "Binance", okx: "OKX", bybit: "Bybit", hyperliquid: "HL", asterdex: "Aster", bingx: "BingX", bitget: "Bitget", gateio: "Gate" }
            return (
              <button
                key={ex}
                type="button"
                onClick={() => setExchange(ex)}
                className={cn(
                  "px-1.5 py-0.5 font-mono text-[10px] transition-colors first:rounded-l-md last:rounded-r-md",
                  exchange === ex
                    ? "bg-secondary text-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )}
                aria-pressed={exchange === ex}
              >
                {labels[ex]}
              </button>
            )
          })}
        </div>

        {/* Слайдер диапазона ±% */}
        <label className="flex items-center gap-2 font-mono text-[11px] text-muted-foreground border border-border rounded-md px-2 py-0.5">
          Диапазон
          <input
            type="range"
            min={0.05}
            max={5.0}
            step={0.05}
            value={rangePct}
            onChange={(e) => setRangePct(Number(e.target.value))}
            className="h-1 w-20 accent-[var(--map-highlight)]"
          />
          <span className="w-12 text-foreground font-semibold">±{rangePct.toFixed(2)}%</span>
        </label>

        {/* Слайдер Силы */}
        <label className="flex items-center gap-2 font-mono text-[11px] text-muted-foreground border border-border rounded-md px-2 py-0.5">
          Сила
          <input
            type="range"
            min={0.05}
            max={5.0}
            step={0.05}
            value={minRatioPct}
            onChange={(e) => setMinRatioPct(Number(e.target.value))}
            className="h-1 w-20 accent-[var(--map-highlight)]"
          />
          <span className="w-12 text-foreground font-semibold">≥{minRatioPct.toFixed(2)}%</span>
        </label>

        {/* Слайдер размера в USD (жесткий фильтр) */}
        <label className="flex items-center gap-2 font-mono text-[11px] text-muted-foreground border border-border rounded-md px-2 py-0.5">
          Объем
          <input
            type="range"
            min={20_000}
            max={2_000_000}
            step={20_000}
            value={minNotionalUsd}
            onChange={(e) => setMinNotionalUsd(Number(e.target.value))}
            className="h-1 w-20 accent-[var(--map-highlight)]"
          />
          <span className="w-16 text-foreground font-semibold">≥{formatUsd(minNotionalUsd)}</span>
        </label>

        {/* Поиск */}
        <input
          type="search"
          placeholder="Тикер..."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="w-24 rounded-md border border-border bg-transparent px-2 py-0.5 font-mono text-[11px] text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring"
        />

        {/* Статистика */}
        <div className="ml-auto flex items-center gap-3 font-mono text-[11px] text-muted-foreground">
          <span>{chips.length} плотностей</span>
          {data && (
            <span suppressHydrationWarning>
              {new Date(data.updatedAt).toLocaleTimeString("ru-RU")}
            </span>
          )}
          <span className={cn("size-1.5 rounded-full", isLoading ? "animate-pulse bg-[var(--map-highlight)]" : "bg-[var(--map-bid-strong)]")} />
        </div>
      </header>

      {/* Подписи размеров монет */}
      <div className="grid grid-cols-3 border-b border-border font-mono text-[11px] text-muted-foreground">
        <span className="py-1 text-center">Малые объемы</span>
        <span className="py-1 text-center">Средние объемы</span>
        <span className="py-1 text-center">Большие объемы</span>
      </div>

      {/* Карта */}
      <div ref={containerRef} className="relative flex-1 overflow-hidden select-none">
        <div className="absolute inset-x-0 top-0 h-1/2 bg-[var(--map-ask-zone)]" />
        <div className="absolute inset-x-0 bottom-0 h-1/2 bg-[var(--map-bid-zone)]" />
        <div className="absolute inset-y-0 left-1/3 w-px bg-[var(--map-gridline)]" />
        <div className="absolute inset-y-0 left-2/3 w-px bg-[var(--map-gridline)]" />

        <GridLines rangePct={rangePct} />

        {isLoading && !data && (
          <div className="absolute inset-0 z-40 flex items-center justify-center">
            <p className="font-mono text-sm text-muted-foreground animate-pulse">
              Сканирую стаканы всех бирж...
            </p>
          </div>
        )}

        {chips.map((chip) => (
          <Chip key={chip.item.id} chip={chip} onHover={onHover} />
        ))}

        {hovered && <Tooltip chip={hovered} containerW={size.w} />}

        {/* Кнопки зума на карте */}
        <div className="absolute bottom-4 right-4 z-30 flex flex-col gap-1.5">
          <button
            type="button"
            onClick={() => setRangePct(prev => Math.max(0.05, Number((prev - 0.1).toFixed(2))))}
            className="flex size-8 items-center justify-center rounded border border-border bg-[var(--map-tooltip)] text-foreground hover:bg-secondary font-bold text-lg select-none cursor-pointer"
            title="Приблизить"
          >
            +
          </button>
          <button
            type="button"
            onClick={() => setRangePct(prev => Math.min(5.0, Number((prev + 0.1).toFixed(2))))}
            className="flex size-8 items-center justify-center rounded border border-border bg-[var(--map-tooltip)] text-foreground hover:bg-secondary font-bold text-lg select-none cursor-pointer"
            title="Отдалить"
          >
            −
          </button>
        </div>
      </div>
    </div>
  )
}
