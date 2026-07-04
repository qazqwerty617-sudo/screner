import type { DensityItem, DensityResponse, Exchange, MarketType, Side } from "@/lib/density-types"

export const dynamic = "force-dynamic"

// ─── API endpoints ───
const BINANCE_SPOT = "https://data-api.binance.vision"
const BINANCE_FUTURES = "https://fapi.binance.com"
const OKX = "https://www.okx.com"
const BYBIT = "https://api.bybit.com"
const HYPERLIQUID = "https://api.hyperliquid.xyz"
const ASTERDEX = "https://fapi.asterdex.com"
const BINGX = "https://open-api.bingx.com"
const BITGET = "https://api.bitget.com"
const GATEIO = "https://api.gateio.ws"

// ─── Жесткие фильтры для реальных крупных плотностей ───
const MAX_DIST_PCT = 5
const BIN_PCT = 0.05
const MIN_NOTIONAL_USD = 100_000 // Абсолютный минимум ($100k)
const MIN_RATIO = 0.003 // Минимум 0.3% от суточного объема
const MAX_PER_SIDE = 4 // Больше реальных крупных плотностей на сторону
const CACHE_TTL_MS = 25_000
const CONCURRENCY = 20
const MIN_JOB_VOLUME_USD = 500_000 // Только ликвидные монеты (>=$500k)

// Сверхстрогая динамическая фильтрация для отсева шума и мелких лимиток
function dynamicMinNotional(volume24h: number): number {
  if (volume24h > 2_000_000_000) return 10_000_000 // BTC, ETH: стены от $10M
  if (volume24h > 500_000_000) return 3_000_000    // SOL, XRP, DOGE: стены от $3M
  if (volume24h > 100_000_000) return 1_000_000    // Средние монеты: стены от $1M
  if (volume24h > 20_000_000) return 300_000       // Мелкие монеты: стены от $300k
  return MIN_NOTIONAL_USD                          // Микрокапы: стены от $100k
}

const EXCLUDED_BASES = new Set([
  "USDC", "FDUSD", "TUSD", "DAI", "USDP", "EUR", "EURI", "AEUR",
  "BUSD", "USD1", "USDE", "XUSD", "USTC", "PYUSD", "USDG", "RLUSD",
  "PAXG", "XAU", "XAUT", "WBTC", "WETH", "STETH", "WBETH", "CBBTC",
  "GUSD", "USDD", "FRAX", "LUSD", "SUSD",
])

interface Job {
  exchange: Exchange
  market: MarketType
  symbol: string
  base: string
  volume24h: number
}

interface UniformDepth {
  bids: [number, number][]
  asks: [number, number][]
}

let cache: { at: number; data: DensityResponse } | null = null
let inflight: Promise<DensityResponse> | null = null

async function fetchJ<T>(url: string, options: RequestInit = {}): Promise<T | null> {
  try {
    const res = await fetch(url, { ...options, cache: "no-store", signal: AbortSignal.timeout(2000) })
    if (!res.ok) return null
    return (await res.json()) as T
  } catch { return null }
}

function extractDensities(job: Job, depth: UniformDepth): DensityItem[] {
  const { bids, asks } = depth
  if (!bids?.length || !asks?.length) return []

  const bestBid = bids[0][0]
  const bestAsk = asks[0][0]
  const mid = (bestBid + bestAsk) / 2
  if (!Number.isFinite(mid) || mid <= 0) return []

  const dynMin = dynamicMinNotional(job.volume24h)
  const out: DensityItem[] = []
  const sides: { side: Side; levels: [number, number][] }[] = [
    { side: "bid", levels: bids },
    { side: "ask", levels: asks },
  ]

  for (const { side, levels } of sides) {
    const bins = new Map<number, { notional: number; weighted: number; bestPrice: number; bestNotional: number }>()

    for (const [price, qty] of levels) {
      const dist = (Math.abs(price - mid) / mid) * 100
      if (dist > MAX_DIST_PCT) continue // Не прерываем, а сканируем весь глубокий стакан (dist до 5%)
      const notional = price * qty
      if (notional <= 0) continue
      const key = Math.floor(dist / BIN_PCT)
      const bin = bins.get(key)
      if (bin) {
        bin.notional += notional
        bin.weighted += dist * notional
        if (notional > bin.bestNotional) { bin.bestNotional = notional; bin.bestPrice = price }
      } else {
        bins.set(key, { notional, weighted: dist * notional, bestPrice: price, bestNotional: notional })
      }
    }

    const candidates: DensityItem[] = []
    for (const bin of bins.values()) {
      const ratio = bin.notional / job.volume24h
      if (bin.notional < dynMin) continue
      if (bin.notional < MIN_NOTIONAL_USD) continue
      if (ratio < MIN_RATIO) continue
      const distPct = bin.weighted / bin.notional
      if (distPct < 0.04) continue // Исключаем спредовый маркетмейкинг шум (< 0.04%)
      candidates.push({
        id: `${job.exchange}-${job.market}-${job.symbol}-${side}-${bin.bestPrice}`,
        exchange: job.exchange,
        symbol: job.symbol,
        base: job.base,
        market: job.market,
        side,
        price: bin.bestPrice,
        notional: Math.round(bin.notional),
        distPct: Number(distPct.toFixed(3)),
        ratio,
        volume24h: Math.round(job.volume24h),
      })
    }
    candidates.sort((a, b) => b.ratio - a.ratio)
    out.push(...candidates.slice(0, MAX_PER_SIDE))
  }
  return out
}

// ─── API Jobs Fetching ───

async function binanceSpotJobs(limit: number): Promise<Job[]> {
  const t = await fetchJ<any[]>(`${BINANCE_SPOT}/api/v3/ticker/24hr`)
  if (!t) return []
  return t.filter(x => x.symbol.endsWith("USDT") && !EXCLUDED_BASES.has(x.symbol.replace(/USDT$/, "")) && Number(x.quoteVolume) >= MIN_JOB_VOLUME_USD)
    .sort((a, b) => Number(b.quoteVolume) - Number(a.quoteVolume)).slice(0, limit)
    .map(x => ({ exchange: "binance" as const, market: "S" as const, symbol: x.symbol, base: x.symbol.replace(/USDT$/, ""), volume24h: Number(x.quoteVolume) }))
}

async function binanceFuturesJobs(limit: number): Promise<Job[]> {
  const t = await fetchJ<any[]>(`${BINANCE_FUTURES}/fapi/v1/ticker/24hr`)
  if (!t) return []
  return t.filter(x => x.symbol.endsWith("USDT") && !EXCLUDED_BASES.has(x.symbol.replace(/USDT$/, "")) && Number(x.quoteVolume) >= MIN_JOB_VOLUME_USD)
    .sort((a, b) => Number(b.quoteVolume) - Number(a.quoteVolume)).slice(0, limit)
    .map(x => ({ exchange: "binance" as const, market: "F" as const, symbol: x.symbol, base: x.symbol.replace(/USDT$/, ""), volume24h: Number(x.quoteVolume) }))
}

async function okxJobs(instType: "SWAP" | "SPOT", limit: number): Promise<Job[]> {
  const res = await fetchJ<{ data: any[] }>(`${OKX}/api/v5/market/tickers?instType=${instType}`)
  if (!res?.data) return []
  const jobs: Job[] = []
  for (const t of res.data) {
    if (!t.instId.includes("-USDT")) continue
    const base = t.instId.split("-")[0]
    if (EXCLUDED_BASES.has(base)) continue
    const last = Number(t.last)
    const volUsd = instType === "SWAP" ? Number(t.volCcy24h) * last : Number(t.volCcy24h)
    if (!Number.isFinite(volUsd) || volUsd < MIN_JOB_VOLUME_USD) continue
    jobs.push({ exchange: "okx", market: instType === "SWAP" ? "F" : "S", symbol: t.instId, base, volume24h: volUsd })
  }
  return jobs.sort((a, b) => b.volume24h - a.volume24h).slice(0, limit)
}

let _okxCtVals: Map<string, number> | null = null
async function getOkxCtVals(): Promise<Map<string, number>> {
  if (_okxCtVals) return _okxCtVals
  const res = await fetchJ<{ data: any[] }>(`${OKX}/api/v5/public/instruments?instType=SWAP`)
  const m = new Map<string, number>()
  for (const i of res?.data ?? []) m.set(i.instId, Number(i.ctVal) || 1)
  _okxCtVals = m
  return m
}

async function bybitJobs(category: "spot" | "linear", limit: number): Promise<Job[]> {
  const res = await fetchJ<{ result: { list: any[] } }>(`${BYBIT}/v5/market/tickers?category=${category}`)
  if (!res?.result?.list) return []
  return res.result.list
    .filter(t => t.symbol.endsWith("USDT") && !EXCLUDED_BASES.has(t.symbol.replace(/USDT$/, "")) && Number(t.turnover24h) >= MIN_JOB_VOLUME_USD)
    .sort((a, b) => Number(b.turnover24h) - Number(a.turnover24h)).slice(0, limit)
    .map(t => ({ exchange: "bybit" as const, market: (category === "linear" ? "F" : "S") as MarketType, symbol: t.symbol, base: t.symbol.replace(/USDT$/, ""), volume24h: Number(t.turnover24h) }))
}

async function hyperliquidJobs(limit: number): Promise<Job[]> {
  const res = await fetchJ<any[]>(`${HYPERLIQUID}/info`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type: "metaAndAssetCtxs" })
  })
  if (!res || res.length < 2 || !res[0]?.universe) return []
  const jobs: Job[] = []
  for (let i = 0; i < res[0].universe.length; i++) {
    const a = res[0].universe[i], c = res[1][i]
    if (!a || !c) continue
    if (EXCLUDED_BASES.has(a.name)) continue
    const vol = parseFloat(c.dayNtlVlm) || 0
    if (vol < MIN_JOB_VOLUME_USD) continue
    jobs.push({ exchange: "hyperliquid", market: "F", symbol: a.name, base: a.name, volume24h: vol })
  }
  return jobs.sort((a, b) => b.volume24h - a.volume24h).slice(0, limit)
}

async function asterdexJobs(limit: number): Promise<Job[]> {
  const t = await fetchJ<any[]>(`${ASTERDEX}/fapi/v1/ticker/24hr`)
  if (!t) return []
  return t.filter(x => x.symbol.endsWith("USDT") && !EXCLUDED_BASES.has(x.symbol.replace(/USDT$/, "")) && Number(x.quoteVolume) >= 100_000)
    .sort((a, b) => Number(b.quoteVolume) - Number(a.quoteVolume)).slice(0, limit)
    .map(x => ({ exchange: "asterdex" as const, market: "F" as const, symbol: x.symbol, base: x.symbol.replace(/USDT$/, ""), volume24h: Number(x.quoteVolume) }))
}

async function bingxJobs(limit: number): Promise<Job[]> {
  const res = await fetchJ<{ data: any[] }>(`${BINGX}/openApi/swap/v2/quote/ticker`)
  if (!res?.data) return []
  return res.data
    .filter(t => t.symbol.endsWith("-USDT") && !EXCLUDED_BASES.has(t.symbol.replace(/-USDT$/, "")) && Number(t.quoteVolume) >= MIN_JOB_VOLUME_USD)
    .sort((a, b) => Number(b.quoteVolume) - Number(a.quoteVolume)).slice(0, limit)
    .map(t => ({ exchange: "bingx" as const, market: "F" as const, symbol: t.symbol, base: t.symbol.replace(/-USDT$/, ""), volume24h: Number(t.quoteVolume) }))
}

async function bitgetJobs(limit: number): Promise<Job[]> {
  const res = await fetchJ<{ data: any[] }>(`${BITGET}/api/v2/mix/market/tickers?productType=USDT-FUTURES`)
  if (!res?.data) return []
  return res.data
    .filter(t => t.symbol.endsWith("USDT") && !EXCLUDED_BASES.has(t.symbol.replace(/USDT$/, "")) && Number(t.usdtVolume || t.quoteVolume) >= MIN_JOB_VOLUME_USD)
    .sort((a, b) => Number(b.usdtVolume || b.quoteVolume) - Number(a.usdtVolume || a.quoteVolume)).slice(0, limit)
    .map(t => ({ exchange: "bitget" as const, market: "F" as const, symbol: t.symbol, base: t.symbol.replace(/USDT$/, ""), volume24h: Number(t.usdtVolume || t.quoteVolume) }))
}

let _gateContracts: Map<string, number> | null = null
async function getGateMultipliers(): Promise<Map<string, number>> {
  if (_gateContracts) return _gateContracts
  const contracts = await fetchJ<any[]>(`${GATEIO}/api/v4/futures/usdt/contracts`)
  const m = new Map<string, number>()
  for (const c of contracts ?? []) m.set(c.name, Number(c.quanto_multiplier) || 1)
  _gateContracts = m
  return m
}

async function gateioJobs(limit: number): Promise<Job[]> {
  const tickers = await fetchJ<any[]>(`${GATEIO}/api/v4/futures/usdt/tickers`)
  if (!tickers) return []
  return tickers
    .filter(t => {
      if (!t.contract.endsWith("_USDT")) return false
      const base = t.contract.replace(/_USDT$/, "")
      return !EXCLUDED_BASES.has(base) && Number(t.volume_24h_quote) >= MIN_JOB_VOLUME_USD
    })
    .sort((a, b) => Number(b.volume_24h_quote) - Number(a.volume_24h_quote)).slice(0, limit)
    .map(t => ({ exchange: "gateio" as const, market: "F" as const, symbol: t.contract, base: t.contract.replace(/_USDT$/, ""), volume24h: Number(t.volume_24h_quote) }))
}

// ─── ГЛУБОКИЙ стакан с реальных API ───

async function fetchDepth(job: Job, okxCtVals: Map<string, number>, gateMultipliers: Map<string, number>): Promise<UniformDepth | null> {
  // Hyperliquid — POST
  if (job.exchange === "hyperliquid") {
    const d = await fetchJ<any>(`${HYPERLIQUID}/info`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "l2Book", coin: job.symbol })
    })
    const lv = d?.levels
    if (!lv || lv.length < 2) return null
    return { bids: lv[0].map((l: any) => [Number(l.px), Number(l.sz)]), asks: lv[1].map((l: any) => [Number(l.px), Number(l.sz)]) }
  }

  // Gate.io (limit=100)
  if (job.exchange === "gateio") {
    const d = await fetchJ<any>(`${GATEIO}/api/v4/futures/usdt/order_book?contract=${job.symbol}&limit=100`)
    if (!d?.asks || !d?.bids) return null
    const mult = gateMultipliers.get(job.symbol) ?? 1
    return {
      bids: d.bids.map((l: any) => [Number(l.p), Number(l.s) * mult]),
      asks: d.asks.map((l: any) => [Number(l.p), Number(l.s) * mult]),
    }
  }

  // BingX (Глубокий limit=500)
  if (job.exchange === "bingx") {
    const d = await fetchJ<{ data: any }>(`${BINGX}/openApi/swap/v2/quote/depth?symbol=${job.symbol}&limit=500`)
    if (!d?.data?.bids || !d?.data?.asks) return null
    return {
      bids: d.data.bids.map(([p, q]: any) => [Number(p), Number(q)]),
      asks: d.data.asks.map(([p, q]: any) => [Number(p), Number(q)]),
    }
  }

  // Bitget (limit=100)
  if (job.exchange === "bitget") {
    const d = await fetchJ<{ data: any }>(`${BITGET}/api/v2/mix/market/merge-depth?productType=USDT-FUTURES&symbol=${job.symbol}&limit=100`)
    if (!d?.data?.asks || !d?.data?.bids) return null
    return {
      bids: d.data.bids.map(([p, q]: any) => [Number(p), Number(q)]),
      asks: d.data.asks.map(([p, q]: any) => [Number(p), Number(q)]),
    }
  }

  // Binance (Глубокий limit=1000)
  if (job.exchange === "binance") {
    const base = job.market === "S" ? `${BINANCE_SPOT}/api/v3/depth` : `${BINANCE_FUTURES}/fapi/v1/depth`
    const d = await fetchJ<any>(`${base}?symbol=${job.symbol}&limit=1000`)
    if (!d?.bids || !d?.asks) return null
    return { bids: d.bids.map(([p, q]: any) => [Number(p), Number(q)]), asks: d.asks.map(([p, q]: any) => [Number(p), Number(q)]) }
  }

  // AsterDEX (limit=100)
  if (job.exchange === "asterdex") {
    const d = await fetchJ<any>(`${ASTERDEX}/fapi/v1/depth?symbol=${job.symbol}&limit=100`)
    if (!d?.bids || !d?.asks) return null
    return { bids: d.bids.map(([p, q]: any) => [Number(p), Number(q)]), asks: d.asks.map(([p, q]: any) => [Number(p), Number(q)]) }
  }

  // OKX (Глубокий sz=400)
  if (job.exchange === "okx") {
    const d = await fetchJ<any>(`${OKX}/api/v5/market/books?instId=${job.symbol}&sz=400`)
    const book = d?.data?.[0]
    if (!book) return null
    const ctVal = okxCtVals.get(job.symbol) ?? 1
    return {
      bids: book.bids.map((lv: string[]) => [Number(lv[0]), Number(lv[1]) * ctVal]),
      asks: book.asks.map((lv: string[]) => [Number(lv[0]), Number(lv[1]) * ctVal]),
    }
  }

  // Bybit (Глубокий limit=500)
  if (job.exchange === "bybit") {
    const d = await fetchJ<any>(`${BYBIT}/v5/market/orderbook?category=${job.market === "F" ? "linear" : "spot"}&symbol=${job.symbol}&limit=500`)
    const r = d?.result
    if (!r?.b || !r?.a) return null
    return { bids: r.b.map((lv: string[]) => [Number(lv[0]), Number(lv[1])]), asks: r.a.map((lv: string[]) => [Number(lv[0]), Number(lv[1])]) }
  }

  return null
}

async function mapC<T, R>(items: T[], fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = []
  for (let i = 0; i < items.length; i += CONCURRENCY) {
    const chunk = items.slice(i, i + CONCURRENCY)
    results.push(...await Promise.all(chunk.map(fn)))
  }
  return results
}

async function buildResponse(): Promise<DensityResponse> {
  const [bS, bF, oSw, oSp, byL, byS, hl, ad, bx, bg, gt, okxCt, gateMult] = await Promise.all([
    binanceSpotJobs(100).catch(() => []),
    binanceFuturesJobs(150).catch(() => []),
    okxJobs("SWAP", 120).catch(() => []),
    okxJobs("SPOT", 60).catch(() => []),
    bybitJobs("linear", 150).catch(() => []),
    bybitJobs("spot", 60).catch(() => []),
    hyperliquidJobs(120).catch(() => []),
    asterdexJobs(30).catch(() => []),
    bingxJobs(120).catch(() => []),
    bitgetJobs(120).catch(() => []),
    gateioJobs(120).catch(() => []),
    getOkxCtVals().catch(() => new Map<string, number>()),
    getGateMultipliers().catch(() => new Map<string, number>()),
  ])

  const jobs = [...bF, ...bS, ...oSw, ...oSp, ...byL, ...byS, ...hl, ...ad, ...bx, ...bg, ...gt]

  const nested = await mapC(jobs, async (job) => {
    const depth = await fetchDepth(job, okxCt, gateMult)
    if (!depth) return []
    return extractDensities(job, depth)
  })

  const items = nested.flat()

  let volLogMin = Number.POSITIVE_INFINITY
  let volLogMax = Number.NEGATIVE_INFINITY
  for (const it of items) {
    const lg = Math.log10(it.volume24h)
    if (lg < volLogMin) volLogMin = lg
    if (lg > volLogMax) volLogMax = lg
  }
  if (!Number.isFinite(volLogMin)) { volLogMin = 6; volLogMax = 10 }

  return { updatedAt: Date.now(), items, volLogMin, volLogMax }
}

export async function GET() {
  if (cache && Date.now() - cache.at < CACHE_TTL_MS) return Response.json(cache.data)
  if (!inflight) {
    inflight = buildResponse()
      .then(data => { cache = { at: Date.now(), data }; return data })
      .finally(() => { inflight = null })
  }
  return Response.json(await inflight)
}
