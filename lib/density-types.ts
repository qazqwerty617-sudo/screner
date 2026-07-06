export type MarketType = "F" | "S"
export type Side = "ask" | "bid"

export type Exchange =
  | "binance"
  | "okx"
  | "bybit"
  | "gate"
  | "bitget"
  | "mexc"
  | "bingx"
  | "hyperliquid"
  | "aster"

export type WallStatus = "new" | "confirmed" | "being_eaten" | "spoofed"

export interface ScoreParts {
  /** 0-40: размер стены относительно среднечасового объёма */
  size: number
  /** 0-25: кратность к медиане уровня стакана */
  book: number
  /** 0-15: близость к цене */
  dist: number
  /** 0-10: время жизни / анти-спуфинг */
  age: number
  /** 0-10: поедание стены */
  eat: number
}

export interface DensityItem {
  id: string
  exchange: Exchange
  /** Полный символ, например BTCUSDT */
  symbol: string
  /** Базовый актив, например BTC */
  base: string
  /** F = фьючерсы (perp), S = спот */
  market: MarketType
  side: Side
  /** Цена уровня плотности */
  price: number
  /** Текущий размер плотности в USD */
  notional: number
  /** Пиковый размер за время жизни, USD */
  peakNotional: number
  /** Расстояние от текущей цены в процентах */
  distPct: number
  /** notional / 24h объём */
  ratio: number
  /** 24h объём торгов в USD */
  volume24h: number
  /** Среднечасовой объём, USD */
  hourlyVol: number
  /** Во сколько раз стена больше медианного уровня стакана */
  medianMult: number
  /** Адаптивный скор 0-100 */
  score: number
  parts: ScoreParts
  status: WallStatus
  /** Возраст стены в секундах */
  ageSec: number
  /** Сколько % стены съедено от пика */
  eatenPct: number
  /** Сколько секунд назад стакан этой монеты сканировался */
  staleSec: number
  /**
   * Составные уровни: если рядом стоящие плотности одной монеты объединены
   * в одну (цена — средневзвешенная, размер — сумма), здесь лежат исходные
   * стены. Заполняется только для кластеров из 2+ уровней.
   */
  levels?: { price: number; notional: number; distPct: number; status: WallStatus }[]
}

export interface EngineStats {
  /** Сколько символов отслеживается всего */
  symbolsTracked: number
  /** Сколько стаканов просканировано за последнюю минуту */
  scansPerMin: number
  /** Сколько стен в реестре */
  wallsTracked: number
  /** Активные биржи */
  exchanges: { id: Exchange; symbols: number; ok: boolean }[]
  /** Время работы движка, сек */
  uptimeSec: number
}

export interface DensityResponse {
  updatedAt: number
  items: DensityItem[]
  stats: EngineStats
  /** Границы log10(volume) для шкалы X */
  volLogMin: number
  volLogMax: number
}
