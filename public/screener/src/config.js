/* ============================================================
   CryptoScalp — Configuration
   ============================================================ */

export const CONFIG = {
    // ── Exchanges ──
    exchanges: {
        binance: {
            name: 'Binance',
            // SPOT: all-market 24h ticker stream (real-time)
            wsSpot: 'wss://stream.binance.com:9443/ws/!ticker@arr',
            // FUTURES: combined stream — tickers + markPrice/funding (1s) + liquidations (event)
            // One socket carries all three all-market streams for true real-time.
            wsFutures: 'wss://fstream.binance.com/stream?streams=!ticker@arr/!markPrice@arr@1s/!forceOrder@arr',
            wsFuturesKline: 'wss://fstream.binance.com/ws',
            wsSpotKline: 'wss://stream.binance.com:9443/ws',
            restSpot: 'https://api.binance.com',
            restFutures: 'https://fapi.binance.com',
            color: '#F0B90B',
        },
        bybit: {
            name: 'Bybit',
            wsBase: 'wss://stream.bybit.com/v5/public/linear',
            wsSpot: 'wss://stream.bybit.com/v5/public/spot',
            restBase: 'https://api.bybit.com',
            color: '#F7A600',
        },
        okx: {
            name: 'OKX',
            wsBase: 'wss://ws.okx.com:8443/ws/v5/public',
            restBase: 'https://www.okx.com',
            color: '#FFFFFF',
        },
    },

    // ── Polling intervals (for data with no all-market WS) ──
    poll: {
        bybitTickersMs: 3000,     // Bybit all-symbol snapshot (funding+OI+mark in one call)
        okxTickersMs: 4000,       // OKX all-symbol snapshot
        binanceOpenInterestMs: 5000,  // Binance OI is per-symbol REST only
        binanceLsRatioMs: 15000,      // Binance global L/S ratio, REST only
        liqGcMs: 5000,            // garbage-collect expired liquidation events
        topN: 60,                 // limit per-symbol REST polling to top-N by volume
    },

    // ── Default active exchange ──
    defaultExchange: 'binance',

    // ── Data limits ──
    maxInstruments: 5000,       // max pairs in memory
    sparklinePoints: 30,        // data points per sparkline
    priceHistoryDepth: 120,     // ticks to keep per symbol

    // ── Rendering ──
    rowHeight: 30,              // px per table row (fixed for virtual scroll)
    overscanRows: 8,            // extra rows above/below viewport
    renderBatchSize: 30,        // max DOM mutations per rAF frame
    flashDurationMs: 300,       // price change flash animation

    // ── WebSocket ──
    ws: {
        reconnectBaseMs: 1000,
        reconnectMaxMs: 30000,
        reconnectMultiplier: 1.5,
        bufferFlushIntervalMs: 16, // ~60fps, flush on rAF
        heartbeatIntervalMs: 30000,
        maxBufferSize: 500,
    },

    // ── Scalping signal thresholds ──
    signals: {
        volumeSpikeMultiplier: 3.0,    // 3× avg volume = spike
        priceChangeAlertPct: 2.0,      // ±2% in timeframe
        spreadAlertPct: 0.15,          // >0.15% spread warning
        volatilityMinPct: 1.5,         // min volatility to highlight
        tradesPerMinSpike: 500,        // trades/min spike threshold
        largeLiquidationUsd: 250_000,  // liq notional (window) to flag as alert
    },

    // ── Alerts ticker (running line) ──
    alerts: {
        liqMinUsd: 100_000,            // liquidations ≥ this hit the ticker
        maxItems: 40,                  // max items kept in running line
    },

    // ── Pagination ──
    defaultPageSize: 50,
    pageSizeOptions: [25, 50, 100, 200],

    // ── Timeframes (ms) ──
    timeframes: {
        '1m':  60_000,
        '5m':  300_000,
        '15m': 900_000,
        '1h':  3_600_000,
    },

    // ── Quote currencies ──
    quoteCurrencies: ['USDT', 'BUSD', 'BTC', 'ETH', 'USDC'],

    // ── Performance monitoring ──
    perf: {
        fpsUpdateIntervalMs: 500,
        showFpsCounter: true,
        logSlowFrames: true,
        slowFrameThresholdMs: 32,  // >32ms = dropped frame
    },

    // ── Custom Canvas Chart settings ──
    chart: {
        defaultSymbol: 'BTCUSDT',
        defaultTimeframe: '5m',
        historyLimit: 150,
        colors: {
            bg: '#0b0b10',
            grid: '#161622',
            text: '#555566',
            up: '#00c853',
            down: '#ff1744',
            accent: '#ffb300',
        }
    }
};

export default CONFIG;
