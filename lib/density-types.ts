export type MarketType = "F" | "S"
export type Side = "ask" | "bid"
export type Exchange = "binance" | "okx" | "bybit" | "hyperliquid" | "asterdex" | "bingx" | "bitget" | "gateio"

export interface DensityItem {
  id: string
  /** Биржа */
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
  /** Размер плотности в USD */
  notional: number
  /** Расстояние от текущей цены в процентах */
  distPct: number
  /** Адаптивная сила: notional / 24h объём (доля дневного объёма) */
  ratio: number
  /** 24h объём торгов в USD */
  volume24h: number
}

export interface DensityResponse {
  updatedAt: number
  items: DensityItem[]
  /** Границы log10(volume) для шкалы X */
  volLogMin: number
  volLogMax: number
}
