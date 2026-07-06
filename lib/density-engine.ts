import type {
  DensityItem,
  DensityResponse,
  EngineStats,
  Exchange,
  MarketType,
  ScoreParts,
  Side,
  WallStatus,
} from "@/lib/density-types"

/**
 * ДВИЖОК КАРТЫ ПЛОТНОСТЕЙ
 *
 * Фоновый сканер: каждая биржа сканируется своим независимым циклом
 * (горячий набор топ-монет каждый проход + ротация хвоста), стены
 * живут в реестре между сканами — это даёт трекинг жизненного цикла:
 * new -> confirmed -> being_eaten / spoofed.
 *
 * Адаптивный скор 0-100:
 *   40% размер стены к среднечасовому объёму монеты
 *   25% кратность к медиане уровня стакана
 *   15% близость к цене
 *   10% время жизни (анти-спуфинг)
 *   10% поедание стены
 */

// ---------- Константы ----------

const VOL_FLOOR_USD = 120_000 // минимальный 24h объём монеты, чтобы её сканировать
const MAX_DIST_PCT = 5
const MIN_WALL_ABS_USD = 15_000 // абсолютный пол против пыли
const MIN_HOURLY_FRAC = 0.05 // стена ≥ 5% среднечасового объёма
const MIN_MEDIAN_MULT = 10 // стена ≥ 10x медианного уровня стакана
const MAX_PER_SIDE = 3

/**
 * Пер-биржевая строгость. BingX и MEXC рисуют синтетическую ликвидность
 * (проверено: топ-100 асков ETH на BingX = $213M против $1.4M на Binance),
 * поэтому для них пороги в разы жёстче.
 *   fracMult     — множитель к порогу «доля от часового объёма»
 *   multMult     — множитель к порогу «кратность к медиане стакана»
 *   maxDailyFrac — стена больше этой доли суточного объёма = фейк, отбрасываем
 */
const EXCHANGE_STRICTNESS: Record<string, { fracMult: number; multMult: number; maxDailyFrac: number }> = {
  binance: { fracMult: 1, multMult: 1, maxDailyFrac: 0.15 },
  okx: { fracMult: 1, multMult: 1, maxDailyFrac: 0.15 },
  hyperliquid: { fracMult: 1, multMult: 1, maxDailyFrac: 0.15 },
  gate: { fracMult: 1.6, multMult: 1.3, maxDailyFrac: 0.1 },
  bitget: { fracMult: 1.6, multMult: 1.3, maxDailyFrac: 0.1 },
  aster: { fracMult: 2.5, multMult: 1.6, maxDailyFrac: 0.08 },
  mexc: { fracMult: 6, multMult: 2.5, maxDailyFrac: 0.04 },
  bingx: { fracMult: 10, multMult: 3, maxDailyFrac: 0.03 },
}
const DEFAULT_STRICTNESS = { fracMult: 2, multMult: 1.5, maxDailyFrac: 0.08 }

/**
 * Санити-чек стакана: если вся ликвидность в пределах ±5% превышает эту долю
 * суточного объёма торгов — книга синтетическая (зеркалированная ММ-ликвидность,
 * как у BingX), реальные стаканы держат единицы процентов дневного оборота.
 */
const BOOK_SYNTHETIC_FRAC = 0.5

/**
 * Анти-лесенка: если после фильтров на одной стороне стакана нашлось больше
 * этого числа «стен» — это ММ-ковёр (ряд одинаковых синтетических ордеров,
 * типично для MEXC/BingX), а не реальные плотности. Отбрасываем всю сторону.
 */
const LADDER_LIMIT = 5

/**
 * Доля глобального объёма монеты для порога пыли: стена на любой бирже должна
 * быть значимой относительно ГЛОБАЛЬНОЙ торговли монетой, а не только против
 * оборота конкретной пары. Иначе на мелкой бирже $600k на BTC выглядит стеной.
 */
const GLOBAL_VOL_WEIGHT = 0.3

/**
 * Соседние стены одной монеты ближе этого расстояния (в % цены) объединяются
 * в одну плотность: 500k на $250 и 500k на $250.6 показываются как 1M на $250.3.
 */
const MERGE_PCT = 0.75
const UNIVERSE_REFRESH_MS = 150_000
const HOT_SET = 140 // топ по объёму, сканируется каждый проход
const ROT_SET = 140 // окно ротации хвоста за проход
const MISS_LIMIT = 3 // сканов подряд без стены -> удаление/спуф
const SPOOF_KEEP_MS = 90_000 // сколько показываем спуф-метку
const STALE_DROP_MS = 15 * 60_000 // символ не сканился 15 мин -> дроп его стен
const SNAPSHOT_TTL_MS = 2_000
const CONFIRM_AGE_SEC = 45
const PRICE_TOUCH_PCT = 0.12 // цена подошла ближе -> стена "торгуется"

// Бин цены: логарифмическая сетка с шагом 0.05% — ключ стабилен при движении цены
const PRICE_BIN_LOG = Math.log(1.0005)

const EXCLUDED_BASES = new Set([
  "USDC", "FDUSD", "TUSD", "DAI", "USDP", "EUR", "EURI", "AEUR", "BUSD",
  "USD1", "USDE", "XUSD", "USTC", "PYUSD", "USDG", "RLUSD", "PAXG", "XAU",
  "XAUT", "WBTC", "WETH", "STETH", "WBETH", "CBBTC", "GUSD", "USDD", "FRAX",
  "LUSD", "SUSD", "USDF", "BFUSD", "USDX", "USDR", "EURT", "USDJ",
])

// Токенизированные акции и индексы (xStocks и т.п.) — не крипта, убираем с карты
const STOCK_BASES = new Set([
  "AAPL", "TSLA", "NVDA", "MSFT", "GOOGL", "GOOG", "AMZN", "META", "COIN",
  "HOOD", "MSTR", "SPY", "QQQ", "CRCL", "GME", "AMC", "PLTR", "NFLX",
  "AVGO", "INTC", "ORCL", "LLY", "V", "JPM", "UNH", "WMT", "XOM", "BRK",
  "TSM", "NDX", "SPX", "DJI", "IWM", "GLD", "SLV", "USO", "ABT", "AMBR",
  "AZN", "BAC", "CSCO", "DFDV", "GS", "HON", "IBM", "JNJ", "KO", "LIN",
  "MCD", "MDT", "MRK", "NVO", "PEP", "PFE", "PG", "PM", "TBLL", "TQQQ",
  "ACN", "ADBE", "AMD", "APP", "ARM", "ASML", "BA", "BABA", "CAT", "CVX",
  "DIS", "GE", "MA", "MU", "NKE", "PYPL", "QCOM", "RDDT", "SNPS", "T",
  "UBER", "VZ", "OPEN", "SBET", "BMNR", "TRON", "UPXI", "STKE", "VAPE",
  "DELL", "HIMS", "COHR", "SPCX", "ANTH", "XAI", "CRWV", "FIG", "KLAR",
  "LMND", "NBIS", "SMCI", "SOFI", "TEM", "VRT", "RGTI", "IONQ", "QUBT",
  "TTWO", "RKLB", "OSCR", "IREN", "WDC", "CBRS", "LUNR", "ACHR", "JOBY",
  "RIVN", "LCID", "NIO", "XPEV", "LI", "RIOT", "MARA", "CLSK", "HUT",
  // Индексы, сырьё, форекс, металлы
  "SP500", "NASDAQ", "NASDAQ100", "NAS100", "SPX500", "USOIL", "UKOIL",
  "WTI", "BRENT", "SILVER", "GOLD", "COPPER", "XAG", "XCU", "XPT", "XPD",
  "CL", "NG", "US30", "US500", "USTEC", "GER40", "UK100", "JPN225", "HK50",
  "TRY", "JPY", "GBP", "AUD", "CHF", "CAD", "NZD", "MXN", "ZAR", "USOIL2",
])

/**
 * Проверка на не-криптовый инструмент: токен-акции (AAPLX, AAPLON),
 * индексные/сырьевые контракты (NCCOXAG2USD, NCSINASDAQ1002USD, QNTSTOCK).
 */
function isStockBase(base: string): boolean {
  if (STOCK_BASES.has(base)) return true
  // Суффиксные обёртки: AAPLX (xStocks), AAPLON (Ondo)
  if (base.length > 2 && base.endsWith("X") && STOCK_BASES.has(base.slice(0, -1))) return true
  if (base.length > 3 && base.endsWith("ON") && STOCK_BASES.has(base.slice(0, -2))) return true
  // Синтетические контракты BingX/MEXC: NCCO* (commodity), NCSI* (stock index), *2USD
  if (base.startsWith("NCCO") || base.startsWith("NCSI") || base.startsWith("NCFX")) return true
  if (base.endsWith("2USD")) return true
  // Явные маркеры в имени
  if (base.includes("STOCK") || base.includes("NASDAQ") || base.includes("SP500")) return true
  if (base.includes("OIL") || base.includes("XAU") || base.includes("GOLD")) return true
  if (base.includes("SPX") || base.includes("NAS100") || base.includes("(")) return true
  return false
}

// ---------- Типы движка ----------

interface Job {
  exchange: Exchange
  market: MarketType
  symbol: string
  base: string
  volume24h: number
  /** множитель контракта (контракты -> монеты) */
  ctVal?: number
}

type Level = [number, number] // [price, qtyInCoins]

interface Depth {
  bids: Level[]
  asks: Level[]
}

interface WallRec {
  key: string
  job: Job
  side: Side
  binKey: number
  price: number
  notional: number
  peakNotional: number
  medianMult: number
  distPct: number
  minDistPct: number
  firstSeen: number
  lastSeen: number
  scans: number
  misses: number
  spoofedAt: number | null
  touched: boolean
}

interface ExchangeAdapter {
  id: Exchange
  label: string
  concurrency: number
  pauseMs: number
  listJobs(): Promise<Job[]>
  fetchDepth(job: Job): Promise<Depth | null>
}

// ---------- Утилиты ----------

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const clamp01 = (x: number) => Math.max(0, Math.min(1, x))

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T | null> {
  try {
    const res = await fetch(url, { ...init, cache: "no-store", signal: AbortSignal.timeout(12_000) })
    if (!res.ok) return null
    return (await res.json()) as T
  } catch {
    return null
  }
}

function sortDepth(d: Depth): Depth {
  d.bids.sort((a, b) => b[0] - a[0])
  d.asks.sort((a, b) => a[0] - b[0])
  return d
}

function toLevels(raw: [string | number, string | number][], mult = 1): Level[] {
  const out: Level[] = []
  for (const [p, q] of raw) {
    const price = Number(p)
    const qty = Number(q) * mult
    if (price > 0 && qty > 0) out.push([price, qty])
  }
  return out
}

// ---------- Адаптеры бирж ----------

const binanceSpot: ExchangeAdapter = {
  id: "binance",
  label: "Binance",
  concurrency: 4,
  pauseMs: 260,
  async listJobs() {
    const t = await fetchJson<{ symbol: string; quoteVolume: string }[]>(
      "https://data-api.binance.vision/api/v3/ticker/24hr",
    )
    if (!t) return []
    return t
      .filter((x) => x.symbol.endsWith("USDT") && Number(x.quoteVolume) >= VOL_FLOOR_USD)
      .map((x) => ({
        exchange: "binance" as const,
        market: "S" as const,
        symbol: x.symbol,
        base: x.symbol.slice(0, -4),
        volume24h: Number(x.quoteVolume),
      }))
  },
  async fetchDepth(job) {
    const d = await fetchJson<{ bids: [string, string][]; asks: [string, string][] }>(
      `https://data-api.binance.vision/api/v3/depth?symbol=${job.symbol}&limit=500`,
    )
    if (!d?.bids || !d?.asks) return null
    return sortDepth({ bids: toLevels(d.bids), asks: toLevels(d.asks) })
  },
}

function makeOkx(): ExchangeAdapter[] {
  let ctVals = new Map<string, number>()
  const swap: ExchangeAdapter = {
    id: "okx",
    label: "OKX",
    concurrency: 6,
    pauseMs: 140,
    async listJobs() {
      const [tick, inst] = await Promise.all([
        fetchJson<{ data: { instId: string; last: string; volCcy24h: string }[] }>(
          "https://www.okx.com/api/v5/market/tickers?instType=SWAP",
        ),
        fetchJson<{ data: { instId: string; ctVal: string }[] }>(
          "https://www.okx.com/api/v5/public/instruments?instType=SWAP",
        ),
      ])
      if (inst?.data) ctVals = new Map(inst.data.map((i) => [i.instId, Number(i.ctVal) || 1]))
      if (!tick?.data) return []
      const jobs: Job[] = []
      for (const t of tick.data) {
        if (!t.instId.endsWith("-USDT-SWAP")) continue
        const volUsd = Number(t.volCcy24h) * Number(t.last)
        if (!(volUsd >= VOL_FLOOR_USD)) continue
        jobs.push({
          exchange: "okx",
          market: "F",
          symbol: t.instId,
          base: t.instId.split("-")[0],
          volume24h: volUsd,
          ctVal: ctVals.get(t.instId) ?? 1,
        })
      }
      return jobs
    },
    async fetchDepth(job) {
      const r = await fetchJson<{ data: { bids: string[][]; asks: string[][] }[] }>(
        `https://www.okx.com/api/v5/market/books?instId=${job.symbol}&sz=400`,
      )
      const b = r?.data?.[0]
      if (!b) return null
      const mult = job.ctVal ?? 1
      return sortDepth({
        bids: toLevels(b.bids.map((l) => [l[0], l[1]] as [string, string]), mult),
        asks: toLevels(b.asks.map((l) => [l[0], l[1]] as [string, string]), mult),
      })
    },
  }
  const spot: ExchangeAdapter = {
    id: "okx",
    label: "OKX",
    concurrency: 6,
    pauseMs: 140,
    async listJobs() {
      const tick = await fetchJson<{ data: { instId: string; volCcy24h: string }[] }>(
        "https://www.okx.com/api/v5/market/tickers?instType=SPOT",
      )
      if (!tick?.data) return []
      const jobs: Job[] = []
      for (const t of tick.data) {
        if (!t.instId.endsWith("-USDT") || t.instId.split("-").length !== 2) continue
        const volUsd = Number(t.volCcy24h)
        if (!(volUsd >= VOL_FLOOR_USD)) continue
        jobs.push({
          exchange: "okx",
          market: "S",
          symbol: t.instId,
          base: t.instId.split("-")[0],
          volume24h: volUsd,
        })
      }
      return jobs
    },
    async fetchDepth(job) {
      const r = await fetchJson<{ data: { bids: string[][]; asks: string[][] }[] }>(
        `https://www.okx.com/api/v5/market/books?instId=${job.symbol}&sz=400`,
      )
      const b = r?.data?.[0]
      if (!b) return null
      return sortDepth({
        bids: toLevels(b.bids.map((l) => [l[0], l[1]] as [string, string])),
        asks: toLevels(b.asks.map((l) => [l[0], l[1]] as [string, string])),
      })
    },
  }
  return [swap, spot]
}

function makeGate(): ExchangeAdapter[] {
  let quanto = new Map<string, number>()
  const fut: ExchangeAdapter = {
    id: "gate",
    label: "Gate",
    concurrency: 6,
    pauseMs: 140,
    async listJobs() {
      const [tick, contracts] = await Promise.all([
        fetchJson<{ contract: string; volume_24h_settle: string; last: string }[]>(
          "https://api.gateio.ws/api/v4/futures/usdt/tickers",
        ),
        fetchJson<{ name: string; quanto_multiplier: string }[]>(
          "https://api.gateio.ws/api/v4/futures/usdt/contracts",
        ),
      ])
      if (contracts) quanto = new Map(contracts.map((c) => [c.name, Number(c.quanto_multiplier) || 1]))
      if (!tick) return []
      const jobs: Job[] = []
      for (const t of tick) {
        if (!t.contract.endsWith("_USDT")) continue
        const volUsd = Number(t.volume_24h_settle)
        if (!(volUsd >= VOL_FLOOR_USD)) continue
        jobs.push({
          exchange: "gate",
          market: "F",
          symbol: t.contract,
          base: t.contract.slice(0, -5),
          volume24h: volUsd,
          ctVal: quanto.get(t.contract) ?? 1,
        })
      }
      return jobs
    },
    async fetchDepth(job) {
      const d = await fetchJson<{ asks: { s: number; p: string }[]; bids: { s: number; p: string }[] }>(
        `https://api.gateio.ws/api/v4/futures/usdt/order_book?contract=${job.symbol}&limit=300`,
      )
      if (!d?.asks || !d?.bids) return null
      const mult = job.ctVal ?? 1
      return sortDepth({
        bids: toLevels(d.bids.map((l) => [l.p, l.s] as [string, number]), mult),
        asks: toLevels(d.asks.map((l) => [l.p, l.s] as [string, number]), mult),
      })
    },
  }
  const spot: ExchangeAdapter = {
    id: "gate",
    label: "Gate",
    concurrency: 6,
    pauseMs: 140,
    async listJobs() {
      const tick = await fetchJson<{ currency_pair: string; quote_volume: string }[]>(
        "https://api.gateio.ws/api/v4/spot/tickers",
      )
      if (!tick) return []
      const jobs: Job[] = []
      for (const t of tick) {
        if (!t.currency_pair.endsWith("_USDT")) continue
        const volUsd = Number(t.quote_volume)
        if (!(volUsd >= VOL_FLOOR_USD)) continue
        jobs.push({
          exchange: "gate",
          market: "S",
          symbol: t.currency_pair,
          base: t.currency_pair.slice(0, -5),
          volume24h: volUsd,
        })
      }
      return jobs
    },
    async fetchDepth(job) {
      const d = await fetchJson<{ asks: [string, string][]; bids: [string, string][] }>(
        `https://api.gateio.ws/api/v4/spot/order_book?currency_pair=${job.symbol}&limit=300`,
      )
      if (!d?.asks || !d?.bids) return null
      return sortDepth({ bids: toLevels(d.bids), asks: toLevels(d.asks) })
    },
  }
  return [fut, spot]
}

function makeBitget(): ExchangeAdapter[] {
  const fut: ExchangeAdapter = {
    id: "bitget",
    label: "Bitget",
    concurrency: 6,
    pauseMs: 140,
    async listJobs() {
      const r = await fetchJson<{ data: { symbol: string; usdtVolume: string }[] }>(
        "https://api.bitget.com/api/v2/mix/market/tickers?productType=USDT-FUTURES",
      )
      if (!r?.data) return []
      return r.data
        .filter((t) => t.symbol.endsWith("USDT") && Number(t.usdtVolume) >= VOL_FLOOR_USD)
        .map((t) => ({
          exchange: "bitget" as const,
          market: "F" as const,
          symbol: t.symbol,
          base: t.symbol.slice(0, -4),
          volume24h: Number(t.usdtVolume),
        }))
    },
    async fetchDepth(job) {
      const r = await fetchJson<{ data: { asks: [string, string][]; bids: [string, string][] } }>(
        `https://api.bitget.com/api/v2/mix/market/orderbook?productType=USDT-FUTURES&symbol=${job.symbol}&limit=150`,
      )
      if (!r?.data) return null
      return sortDepth({ bids: toLevels(r.data.bids), asks: toLevels(r.data.asks) })
    },
  }
  const spot: ExchangeAdapter = {
    id: "bitget",
    label: "Bitget",
    concurrency: 6,
    pauseMs: 140,
    async listJobs() {
      const r = await fetchJson<{ data: { symbol: string; usdtVolume: string }[] }>(
        "https://api.bitget.com/api/v2/spot/market/tickers",
      )
      if (!r?.data) return []
      return r.data
        .filter((t) => t.symbol.endsWith("USDT") && Number(t.usdtVolume) >= VOL_FLOOR_USD)
        .map((t) => ({
          exchange: "bitget" as const,
          market: "S" as const,
          symbol: t.symbol,
          base: t.symbol.slice(0, -4),
          volume24h: Number(t.usdtVolume),
        }))
    },
    async fetchDepth(job) {
      const r = await fetchJson<{ data: { asks: [string, string][]; bids: [string, string][] } }>(
        `https://api.bitget.com/api/v2/spot/market/orderbook?symbol=${job.symbol}&limit=150`,
      )
      if (!r?.data) return null
      return sortDepth({ bids: toLevels(r.data.bids), asks: toLevels(r.data.asks) })
    },
  }
  return [fut, spot]
}

function makeMexc(): ExchangeAdapter[] {
  let sizes = new Map<string, number>()
  const fut: ExchangeAdapter = {
    id: "mexc",
    label: "MEXC",
    concurrency: 6,
    pauseMs: 150,
    async listJobs() {
      const [tick, detail] = await Promise.all([
        fetchJson<{ data: { symbol: string; amount24: number }[] }>("https://contract.mexc.com/api/v1/contract/ticker"),
        fetchJson<{ data: { symbol: string; contractSize: number }[] }>(
          "https://contract.mexc.com/api/v1/contract/detail",
        ),
      ])
      if (detail?.data) sizes = new Map(detail.data.map((d) => [d.symbol, d.contractSize || 1]))
      if (!tick?.data) return []
      return tick.data
        .filter((t) => t.symbol.endsWith("_USDT") && t.amount24 >= VOL_FLOOR_USD)
        .map((t) => ({
          exchange: "mexc" as const,
          market: "F" as const,
          symbol: t.symbol,
          base: t.symbol.slice(0, -5),
          volume24h: t.amount24,
          ctVal: sizes.get(t.symbol) ?? 1,
        }))
    },
    async fetchDepth(job) {
      const r = await fetchJson<{ data: { asks: [number, number, number][]; bids: [number, number, number][] } }>(
        `https://contract.mexc.com/api/v1/contract/depth/${job.symbol}?limit=200`,
      )
      if (!r?.data) return null
      const mult = job.ctVal ?? 1
      return sortDepth({
        bids: toLevels(r.data.bids.map((l) => [l[0], l[1]] as [number, number]), mult),
        asks: toLevels(r.data.asks.map((l) => [l[0], l[1]] as [number, number]), mult),
      })
    },
  }
  const spot: ExchangeAdapter = {
    id: "mexc",
    label: "MEXC",
    concurrency: 5,
    pauseMs: 180,
    async listJobs() {
      const t = await fetchJson<{ symbol: string; quoteVolume: string }[]>(
        "https://api.mexc.com/api/v3/ticker/24hr",
      )
      if (!t) return []
      return t
        .filter((x) => x.symbol.endsWith("USDT") && Number(x.quoteVolume) >= VOL_FLOOR_USD)
        .map((x) => ({
          exchange: "mexc" as const,
          market: "S" as const,
          symbol: x.symbol,
          base: x.symbol.slice(0, -4),
          volume24h: Number(x.quoteVolume),
        }))
    },
    async fetchDepth(job) {
      const d = await fetchJson<{ bids: [string, string][]; asks: [string, string][] }>(
        `https://api.mexc.com/api/v3/depth?symbol=${job.symbol}&limit=500`,
      )
      if (!d?.bids || !d?.asks) return null
      return sortDepth({ bids: toLevels(d.bids), asks: toLevels(d.asks) })
    },
  }
  return [fut, spot]
}

const bingx: ExchangeAdapter = {
  id: "bingx",
  label: "BingX",
  concurrency: 5,
  pauseMs: 180,
  async listJobs() {
    const r = await fetchJson<{ data: { symbol: string; quoteVolume: string }[] }>(
      "https://open-api.bingx.com/openApi/swap/v2/quote/ticker",
    )
    if (!r?.data) return []
    return r.data
      .filter((t) => t.symbol.endsWith("-USDT") && Number(t.quoteVolume) >= VOL_FLOOR_USD)
      .map((t) => ({
        exchange: "bingx" as const,
        market: "F" as const,
        symbol: t.symbol,
        base: t.symbol.slice(0, -5),
        volume24h: Number(t.quoteVolume),
      }))
  },
  async fetchDepth(job) {
    const r = await fetchJson<{ data: { bids: [string, string][]; asks: [string, string][] } }>(
      `https://open-api.bingx.com/openApi/swap/v2/quote/depth?symbol=${job.symbol}&limit=500`,
    )
    if (!r?.data) return null
    return sortDepth({ bids: toLevels(r.data.bids), asks: toLevels(r.data.asks) })
  },
}

const hyperliquid: ExchangeAdapter = {
  id: "hyperliquid",
  label: "Hyperliquid",
  concurrency: 3,
  pauseMs: 300,
  async listJobs() {
    const r = await fetchJson<
      [{ universe: { name: string }[] }, { dayNtlVlm: string; markPx: string }[]]
    >("https://api.hyperliquid.xyz/info", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "metaAndAssetCtxs" }),
    })
    if (!r) return []
    const [meta, ctxs] = r
    const jobs: Job[] = []
    for (let i = 0; i < meta.universe.length; i++) {
      const vol = Number(ctxs[i]?.dayNtlVlm)
      if (!(vol >= VOL_FLOOR_USD)) continue
      jobs.push({
        exchange: "hyperliquid",
        market: "F",
        symbol: meta.universe[i].name,
        base: meta.universe[i].name,
        volume24h: vol,
      })
    }
    return jobs
  },
  async fetchDepth(job) {
    const r = await fetchJson<{ levels: [{ px: string; sz: string }[], { px: string; sz: string }[]] }>(
      "https://api.hyperliquid.xyz/info",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // nSigFigs=4 — агрегированные бины, шире покрытие стакана (иначе всего 20 сырых уровней)
        body: JSON.stringify({ type: "l2Book", coin: job.symbol, nSigFigs: 4 }),
      },
    )
    if (!r?.levels) return null
    return sortDepth({
      bids: toLevels(r.levels[0].map((l) => [l.px, l.sz] as [string, string])),
      asks: toLevels(r.levels[1].map((l) => [l.px, l.sz] as [string, string])),
    })
  },
}

const aster: ExchangeAdapter = {
  id: "aster",
  label: "AsterDex",
  concurrency: 4,
  pauseMs: 200,
  async listJobs() {
    const t = await fetchJson<{ symbol: string; quoteVolume: string }[]>(
      "https://fapi.asterdex.com/fapi/v1/ticker/24hr",
    )
    if (!t) return []
    return t
      .filter((x) => x.symbol.endsWith("USDT") && Number(x.quoteVolume) >= VOL_FLOOR_USD)
      .map((x) => ({
        exchange: "aster" as const,
        market: "F" as const,
        symbol: x.symbol,
        base: x.symbol.slice(0, -4),
        volume24h: Number(x.quoteVolume),
      }))
  },
  async fetchDepth(job) {
    const d = await fetchJson<{ bids: [string, string][]; asks: [string, string][] }>(
      `https://fapi.asterdex.com/fapi/v1/depth?symbol=${job.symbol}&limit=500`,
    )
    if (!d?.bids || !d?.asks) return null
    return sortDepth({ bids: toLevels(d.bids), asks: toLevels(d.asks) })
  },
}

// ---------- Скоринг ----------

function computeScore(
  notional: number,
  hourlyVol: number,
  medianMult: number,
  distPct: number,
  ageSec: number,
  eatenPct: number,
  spoofed: boolean,
): { score: number; parts: ScoreParts } {
  // 40%: размер стены к среднечасовому объёму (лог-шкала: 3% -> 0, 150% -> максимум)
  const frac = notional / Math.max(hourlyVol, 1)
  const size = 40 * clamp01(Math.log10(Math.max(frac, 1e-9) / 0.03) / Math.log10(1.5 / 0.03))
  // 25%: кратность к медиане стакана (лог-шкала: 8x -> 0, 400x -> максимум)
  const book = 25 * clamp01(Math.log10(Math.max(medianMult, 1) / 8) / Math.log10(400 / 8))
  // 15%: близость к цене
  const dist = 15 * clamp01(1 - distPct / MAX_DIST_PCT)
  // 10%: время жизни (5 минут -> максимум), спуф обнуляет
  const age = spoofed ? 0 : 10 * clamp01(ageSec / 300)
  // 10%: поедание — частично съеденная, но стоящая стена = реальный интерес
  let eat = 4
  if (eatenPct >= 5 && eatenPct <= 55) eat = 10
  else if (eatenPct > 55) eat = 1
  if (spoofed) eat = 0

  const raw = size + book + dist + age + eat
  const score = spoofed ? raw * 0.35 : raw
  return {
    score: Math.round(score),
    parts: {
      size: Math.round(size * 10) / 10,
      book: Math.round(book * 10) / 10,
      dist: Math.round(dist * 10) / 10,
      age: Math.round(age * 10) / 10,
      eat: Math.round(eat * 10) / 10,
    },
  }
}

// ---------- Движок ----------

interface AdapterState {
  adapter: ExchangeAdapter
  jobs: Job[]
  rotPtr: number
  lastUniverseAt: number
  ok: boolean
}

class DensityEngine {
  private walls = new Map<string, WallRec>()
  private symbolLastScan = new Map<string, number>()
  private states: AdapterState[] = []
  private startedAt = 0
  private scanTimestamps: number[] = []
  private snapshot: { at: number; data: DensityResponse } | null = null
  private running = false
  /** Глобальный суточный объём по базовой монете (сумма по всем биржам и рынкам) */
  private globalVol = new Map<string, number>()

  private rebuildGlobalVol() {
    const agg = new Map<string, number>()
    for (const st of this.states) {
      for (const j of st.jobs) agg.set(j.base, (agg.get(j.base) ?? 0) + j.volume24h)
    }
    this.globalVol = agg
  }

  stop() {
    this.running = false
  }

  start() {
    if (this.running) return
    this.running = true
    this.startedAt = Date.now()
    const adapters = [binanceSpot, ...makeOkx(), ...makeGate(), ...makeBitget(), ...makeMexc(), bingx, hyperliquid, aster]
    this.states = adapters.map((adapter) => ({ adapter, jobs: [], rotPtr: 0, lastUniverseAt: 0, ok: true }))
    for (const st of this.states) void this.runLoop(st)
  }

  private async runLoop(st: AdapterState) {
    while (this.running) {
      try {
        // Обновляем вселенную символов
        if (Date.now() - st.lastUniverseAt > UNIVERSE_REFRESH_MS || st.jobs.length === 0) {
          const jobs = await st.adapter.listJobs()
          if (jobs.length > 0) {
            st.jobs = jobs
              .filter((j) => !EXCLUDED_BASES.has(j.base) && !isStockBase(j.base))
              .sort((a, b) => b.volume24h - a.volume24h)
            st.ok = true
            this.rebuildGlobalVol()
          } else {
            st.ok = st.jobs.length > 0
          }
          st.lastUniverseAt = Date.now()
        }
        if (st.jobs.length === 0) {
          await sleep(20_000)
          continue
        }

        // Горячий набор + ротация хвоста
        const hot = st.jobs.slice(0, HOT_SET)
        const tail = st.jobs.slice(HOT_SET)
        let batch = hot
        if (tail.length > 0) {
          const rot: Job[] = []
          for (let i = 0; i < Math.min(ROT_SET, tail.length); i++) {
            rot.push(tail[(st.rotPtr + i) % tail.length])
          }
          st.rotPtr = (st.rotPtr + ROT_SET) % tail.length
          batch = [...hot, ...rot]
        }

        for (let i = 0; i < batch.length && this.running; i += st.adapter.concurrency) {
          const chunk = batch.slice(i, i + st.adapter.concurrency)
          await Promise.all(chunk.map((job) => this.scanSymbol(st, job)))
          await sleep(st.adapter.pauseMs)
        }
        this.gc()
      } catch (err) {
        console.error(`[DensityEngine] Error in runLoop for adapter ${st.adapter.label} (${st.adapter.id}):`, err)
        st.ok = false
        await sleep(10_000)
      }
    }
  }

  private symKey(job: Job): string {
    return `${job.exchange}:${job.market}:${job.symbol}`
  }

  private async scanSymbol(st: AdapterState, job: Job) {
    const depth = await st.adapter.fetchDepth(job)
    if (!depth || depth.bids.length === 0 || depth.asks.length === 0) return
    const now = Date.now()
    this.symbolLastScan.set(this.symKey(job), now)
    this.scanTimestamps.push(now)

    const mid = (depth.bids[0][0] + depth.asks[0][0]) / 2
    if (!Number.isFinite(mid) || mid <= 0) return
    const hourlyVol = job.volume24h / 24

    // Медиана размера уровня (в USD) в пределах ±5%
    const levelNotionals: number[] = []
    const collect = (levels: Level[]) => {
      for (const [p, q] of levels) {
        const d = (Math.abs(p - mid) / mid) * 100
        if (d > MAX_DIST_PCT) break
        levelNotionals.push(p * q)
      }
    }
    collect(depth.bids)
    collect(depth.asks)
    if (levelNotionals.length < 10) return
    const sortedLv = [...levelNotionals].sort((a, b) => a - b)
    const median = sortedLv[Math.floor(sortedLv.length / 2)] || 1

    const strict = EXCHANGE_STRICTNESS[job.exchange] ?? DEFAULT_STRICTNESS

    // Санити-чек: суммарная ликвидность ±5% против суточного объёма.
    // Синтетические книги (BingX) показывают ликвидность >> реального оборота.
    const totalBookUsd = levelNotionals.reduce((a, b) => a + b, 0)
    if (totalBookUsd > job.volume24h * BOOK_SYNTHETIC_FRAC) return

    // Порог стены: адаптивный к объёму монеты, структуре стакана и честности биржи.
    // КЛЮЧЕВОЕ: порог считаем от ГЛОБАЛЬНОГО объёма монеты (по всем биржам),
    // чтобы $2M на BTC не считались стеной на мелкой паре — для BTC с глобальным
    // оборотом ~$20B/сутки порог выходит ~$40M+, а для мемкоина — десятки тысяч.
    const globalDaily = Math.max(this.globalVol.get(job.base) ?? 0, job.volume24h)
    const effHourly = Math.max(hourlyVol, (globalDaily / 24) * GLOBAL_VOL_WEIGHT)
    const wallFloor = Math.max(MIN_WALL_ABS_USD, effHourly * MIN_HOURLY_FRAC * strict.fracMult)
    const multFloor = MIN_MEDIAN_MULT * strict.multMult
    // Потолок: стена крупнее maxDailyFrac суточного объёма — фейк/зеркало, не показываем
    const wallCeil = job.volume24h * strict.maxDailyFrac
    if (wallCeil <= wallFloor) return // пара слишком мелкая для честной стены этой монеты

    // Кластеризация в бины по лог-сетке цены (ключ стабилен при движении mid)
    const detect = (levels: Level[], side: Side) => {
      const bins = new Map<number, { notional: number; bestPrice: number; bestN: number }>()
      for (const [p, q] of levels) {
        const d = (Math.abs(p - mid) / mid) * 100
        if (d > MAX_DIST_PCT) break
        const n = p * q
        const key = Math.round(Math.log(p) / PRICE_BIN_LOG)
        const bin = bins.get(key)
        if (bin) {
          bin.notional += n
          if (n > bin.bestN) {
            bin.bestN = n
            bin.bestPrice = p
          }
        } else {
          bins.set(key, { notional: n, bestPrice: p, bestN: n })
        }
      }
      const found: { binKey: number; notional: number; price: number; mult: number; distPct: number }[] = []
      for (const [binKey, bin] of bins) {
        const distPct = (Math.abs(bin.bestPrice - mid) / mid) * 100
        if (distPct < 0.03) continue // спред / маркетмейкинг у самой цены
        if (bin.notional < wallFloor) continue
        if (bin.notional > wallCeil) continue // нереально большая = синтетика
        const mult = bin.notional / median
        if (mult < multFloor) continue
        found.push({ binKey, notional: bin.notional, price: bin.bestPrice, mult, distPct })
      }
      // Анти-лесенка: много прошедших фильтр «стен» на одной стороне = ММ-ковёр
      // из зеркальных ордеров (типично MEXC/BingX), реальных плотностей столько
      // не бывает. Отбрасываем сторону целиком.
      if (found.length > LADDER_LIMIT) return []
      found.sort((a, b) => b.notional - a.notional)
      // Детектор однородного ко��ра: у зеркальной ликвидности все «стены»
      // почти одинаковые (45M/44M/43M...). Реальная стена выделяется.
      // Для недоверенных бирж требуем, чтобы топ-стена была ≥1.4x второй.
      if (strict.fracMult >= 5 && found.length >= 2 && found[0].notional < found[1].notional * 1.4) {
        return []
      }
      // Для недоверенных бирж отдаём только одну сильнейшую стену на сторону
      const cap = strict.fracMult >= 5 ? 1 : MAX_PER_SIDE
      return found.slice(0, cap)
    }

    const detected = [
      ...detect(depth.asks, "ask" as Side).map((w) => ({ ...w, side: "ask" as Side })),
      ...detect(depth.bids, "bid" as Side).map((w) => ({ ...w, side: "bid" as Side })),
    ]

    const sym = this.symKey(job)
    const seen = new Set<string>()

    for (const w of detected) {
      const key = `${sym}:${w.side}:${w.binKey}`
      seen.add(key)
      const rec = this.walls.get(key)
      if (rec) {
        rec.lastSeen = now
        rec.scans++
        rec.misses = 0
        rec.notional = w.notional
        rec.peakNotional = Math.max(rec.peakNotional, w.notional)
        rec.price = w.price
        rec.medianMult = w.mult
        rec.distPct = w.distPct
        rec.minDistPct = Math.min(rec.minDistPct, w.distPct)
        if (w.distPct <= PRICE_TOUCH_PCT) rec.touched = true
        rec.job = job
        rec.spoofedAt = null
      } else {
        this.walls.set(key, {
          key,
          job,
          side: w.side,
          binKey: w.binKey,
          price: w.price,
          notional: w.notional,
          peakNotional: w.notional,
          medianMult: w.mult,
          distPct: w.distPct,
          minDistPct: w.distPct,
          firstSeen: now,
          lastSeen: now,
          scans: 1,
          misses: 0,
          spoofedAt: null,
          touched: w.distPct <= PRICE_TOUCH_PCT,
        })
      }
    }

    // Стены этого символа, которых больше нет в стакане
    for (const [key, rec] of this.walls) {
      if (!key.startsWith(`${sym}:`) || seen.has(key)) continue
      if (rec.spoofedAt) continue
      rec.misses++
      if (rec.misses >= MISS_LIMIT) {
        // Цена подходила к стене -> съедена (честно), удаляем.
        // Цена НЕ подходила, а стена исчезла -> спуф, помечаем.
        if (rec.touched || rec.minDistPct <= PRICE_TOUCH_PCT * 2.5) {
          this.walls.delete(key)
        } else if (rec.scans >= 2 && rec.peakNotional > 0) {
          rec.spoofedAt = now
        } else {
          this.walls.delete(key) // мелькнула один раз — просто шум
        }
      }
    }
  }

  private gc() {
    const now = Date.now()
    for (const [key, rec] of this.walls) {
      if (rec.spoofedAt && now - rec.spoofedAt > SPOOF_KEEP_MS) {
        this.walls.delete(key)
        continue
      }
      const lastScan = this.symbolLastScan.get(this.symKey(rec.job)) ?? 0
      if (now - lastScan > STALE_DROP_MS) this.walls.delete(key)
    }
    const cutoff = now - 60_000
    while (this.scanTimestamps.length > 0 && this.scanTimestamps[0] < cutoff) {
      this.scanTimestamps.shift()
    }
    if (this.scanTimestamps.length > 50_000) this.scanTimestamps.splice(0, 25_000)
  }

  getSnapshot(): DensityResponse {
    if (this.snapshot && Date.now() - this.snapshot.at < SNAPSHOT_TTL_MS) return this.snapshot.data
    const now = Date.now()
    const items: DensityItem[] = []

    for (const rec of this.walls.values()) {
      const ageSec = Math.round((now - rec.firstSeen) / 1000)
      const eatenPct = rec.peakNotional > 0 ? Math.max(0, (1 - rec.notional / rec.peakNotional) * 100) : 0
      const spoofed = rec.spoofedAt !== null
      const hourlyVol = rec.job.volume24h / 24
      const { score, parts } = computeScore(
        rec.notional,
        hourlyVol,
        rec.medianMult,
        rec.distPct,
        ageSec,
        eatenPct,
        spoofed,
      )
      let status: WallStatus = "new"
      if (spoofed) status = "spoofed"
      else if (eatenPct >= 15) status = "being_eaten"
      else if (ageSec >= CONFIRM_AGE_SEC && rec.scans >= 2) status = "confirmed"

      const lastScan = this.symbolLastScan.get(this.symKey(rec.job)) ?? rec.lastSeen
      items.push({
        id: rec.key,
        exchange: rec.job.exchange,
        symbol: rec.job.symbol,
        base: rec.job.base,
        market: rec.job.market,
        side: rec.side,
        price: rec.price,
        notional: Math.round(rec.notional),
        peakNotional: Math.round(rec.peakNotional),
        distPct: Number(rec.distPct.toFixed(3)),
        ratio: rec.notional / rec.job.volume24h,
        volume24h: Math.round(rec.job.volume24h),
        hourlyVol: Math.round(hourlyVol),
        medianMult: Math.round(rec.medianMult),
        score,
        parts,
        status,
        ageSec,
        eatenPct: Math.round(eatenPct),
        staleSec: Math.round((now - lastScan) / 1000),
      })
    }

    // Кластеризация: соседние стены одной монеты (одна биржа, рынок, сторона),
    // стоящие ближе MERGE_PCT друг к другу, объединяются в одну плотность:
    // размер — сумма, цена — средневзвешенная. Исходные уровни идут в levels.
    const byGroup = new Map<string, DensityItem[]>()
    for (const it of items) {
      const k = `${it.exchange}:${it.market}:${it.base}:${it.side}`
      const arr = byGroup.get(k)
      if (arr) arr.push(it)
      else byGroup.set(k, [it])
    }

    const mergeCluster = (cluster: DensityItem[]): DensityItem => {
      if (cluster.length === 1) return cluster[0]
      const total = cluster.reduce((s, c) => s + c.notional, 0)
      const wPrice = cluster.reduce((s, c) => s + c.price * c.notional, 0) / total
      const wDist = cluster.reduce((s, c) => s + c.distPct * c.notional, 0) / total
      // Базой кластера берём сильнейшую стену — её скор/статус репрезентативны
      const lead = cluster.reduce((a, b) => (b.score > a.score ? b : a))
      return {
        ...lead,
        id: `${lead.id}+${cluster.length - 1}`,
        price: wPrice,
        notional: total,
        peakNotional: cluster.reduce((s, c) => s + c.peakNotional, 0),
        distPct: Number(wDist.toFixed(3)),
        ratio: total / lead.volume24h,
        medianMult: Math.round(cluster.reduce((s, c) => s + c.medianMult, 0)),
        levels: [...cluster]
          .sort((a, b) => a.price - b.price)
          .map((c) => ({ price: c.price, notional: c.notional, distPct: c.distPct, status: c.status })),
      }
    }

    const merged: DensityItem[] = []
    for (const group of byGroup.values()) {
      group.sort((a, b) => a.price - b.price)
      let cluster: DensityItem[] = []
      for (const it of group) {
        const last = cluster[cluster.length - 1]
        if (last && Math.abs(it.price - last.price) / last.price <= MERGE_PCT / 100) {
          cluster.push(it)
        } else {
          if (cluster.length > 0) merged.push(mergeCluster(cluster))
          cluster = [it]
        }
      }
      if (cluster.length > 0) merged.push(mergeCluster(cluster))
    }

    merged.sort((a, b) => b.score - a.score)
    // Максимум 2 кластера на сторону для каждой пары (биржа, рынок, монета)
    const perKey = new Map<string, number>()
    const deduped: DensityItem[] = []
    for (const it of merged) {
      const k = `${it.exchange}:${it.market}:${it.base}:${it.side}`
      const cnt = perKey.get(k) ?? 0
      if (cnt >= 2) continue
      perKey.set(k, cnt + 1)
      deduped.push(it)
    }
    const capped = deduped.slice(0, 1200)

    let volLogMin = Number.POSITIVE_INFINITY
    let volLogMax = Number.NEGATIVE_INFINITY
    for (const it of capped) {
      const lg = Math.log10(it.volume24h)
      if (lg < volLogMin) volLogMin = lg
      if (lg > volLogMax) volLogMax = lg
    }
    if (!Number.isFinite(volLogMin)) {
      volLogMin = 5
      volLogMax = 10
    }

    // Статистика по биржам
    const exMap = new Map<Exchange, { symbols: number; ok: boolean }>()
    for (const st of this.states) {
      const cur = exMap.get(st.adapter.id) ?? { symbols: 0, ok: true }
      cur.symbols += st.jobs.length
      cur.ok = cur.ok && st.ok
      exMap.set(st.adapter.id, cur)
    }
    const stats: EngineStats = {
      symbolsTracked: this.states.reduce((s, st) => s + st.jobs.length, 0),
      scansPerMin: this.scanTimestamps.length,
      wallsTracked: this.walls.size,
      exchanges: [...exMap.entries()].map(([id, v]) => ({ id, symbols: v.symbols, ok: v.ok })),
      uptimeSec: Math.round((now - this.startedAt) / 1000),
    }

    const data: DensityResponse = { updatedAt: now, items: capped, stats, volLogMin, volLogMax }
    this.snapshot = { at: now, data }
    return data
  }
}

// Синглтон, переживающий HMR. При изменении версии старый движок
// останавливается и создаётся новый с актуальным кодом.
const ENGINE_VERSION = 10
const g = globalThis as unknown as {
  __densityEngine?: DensityEngine
  __densityEngineV?: number
}

export function getEngine(): DensityEngine {
  if (!g.__densityEngine || g.__densityEngineV !== ENGINE_VERSION) {
    // Старый экземпляр мог быть создан кодом без метода stop() — проверяем
    if (g.__densityEngine && typeof g.__densityEngine.stop === "function") {
      g.__densityEngine.stop()
    }
    g.__densityEngine = new DensityEngine()
    g.__densityEngineV = ENGINE_VERSION
    g.__densityEngine.start()
  }
  return g.__densityEngine
}
