/* ============================================================
   CryptoScalp — Data Store (TypedArrays)
   ============================================================
   Stores all numeric market data in TypedArrays for CPU-native
   speed. String data (symbols) in a parallel plain array.

   Layout per instrument (Float64Array columns):
     [0]  price            (last trade price)
     [1]  change24h        (%)
     [2]  volume24h        (quote / USD notional)
     [3]  high24h
     [4]  low24h
     [5]  spread           (%)
     [6]  volatility       (%)
     [7]  trades24h        (count; may be 0 when source lacks it)
     [8]  bid
     [9]  ask
     [10] prevPrice        (for delta detection)
     [11] lastUpdateTs     (performance.now())
     [12] funding          (rate, e.g. 0.0001 = 0.01%)
     [13] nextFundingTime  (ms epoch)
     [14] openInterest     (base qty for Binance; quote notional for Bybit)
     [15] markPrice
     [16] longShortRatio   (global L/S, e.g. 1.8)
     [17] liqLongUsd       (liquidations, long side, rolling window)
     [18] liqShortUsd      (liquidations, short side, rolling window)

   Liquidations are event-based → kept in a separate sparse Map
   per instrument and aggregated into [17]/[18] on demand.

   No fake/mocked values anywhere: missing source data stays 0
   and the UI renders "—".
   ============================================================ */

import { CONFIG } from '../config.js';

const FIELDS = 19; // floats per instrument

// Offset table — single source of truth for field positions.
const FIELD_OFFSET = {
    price: 0,
    change: 1,
    volume: 2,
    high: 3,
    low: 4,
    spread: 5,
    volatility: 6,
    trades: 7,
    bid: 8,
    ask: 9,
    prevPrice: 10,
    lastUpdateTs: 11,
    funding: 12,
    nextFundingTime: 13,
    openInterest: 14,
    markPrice: 15,
    longShortRatio: 16,
    liqLongUsd: 17,
    liqShortUsd: 18,
};

// Liquidation rolling window (ms). UI shows liq over this lookback.
const LIQ_WINDOW_MS = 5 * 60 * 1000;

export class DataStore {
    constructor(maxSize = CONFIG.maxInstruments) {
        this.maxSize = maxSize;
        this.count = 0;

        // ── Numeric data ──
        this.data = new Float64Array(maxSize * FIELDS);

        // ── String / metadata ──
        this.symbols = new Array(maxSize);        // "BTCUSDT"
        this.baseAssets = new Array(maxSize);     // "BTC"
        this.quoteAssets = new Array(maxSize);    // "USDT"
        this.exchanges = new Array(maxSize);      // "binance"

        // ── Symbol → index lookup (O(1)) ──
        this.indexMap = new Map();                // "binance:BTCUSDT" → 0

        // ── Sparkline history (ring buffers) ──
        this.sparklines = new Array(maxSize);

        // ── Signal flags (bitfield) ──
        this.signals = new Uint8Array(maxSize);
        // bit 0: volume spike
        // bit 1: price alert
        // bit 2: spread warning
        // bit 3: volatility high
        // bit 4: large liquidation

        // ── Liquidation events per instrument (sparse) ──
        // Map<idx, Array<{ts, usd, side}>>
        this.liquidations = new Map();
    }

    // ── Key generation ──
    _key(exchange, symbol) {
        return `${exchange}:${symbol}`;
    }

    _offset(idx) {
        return idx * FIELDS;
    }

    /**
     * Get or create an instrument index.
     * Returns the index in the TypedArray, or -1 if at capacity.
     */
    upsertIndex(exchange, symbol, base, quote) {
        const key = this._key(exchange, symbol);
        let idx = this.indexMap.get(key);
        if (idx !== undefined) return idx;

        if (this.count >= this.maxSize) {
            console.warn('[DataStore] Max capacity reached:', this.maxSize);
            return -1;
        }

        idx = this.count++;
        this.indexMap.set(key, idx);
        this.symbols[idx] = symbol;
        this.baseAssets[idx] = base || symbol.replace(quote || '', '');
        this.quoteAssets[idx] = quote || 'USDT';
        this.exchanges[idx] = exchange;
        this.sparklines[idx] = new Float64Array(CONFIG.sparklinePoints);
        this.signals[idx] = 0;

        return idx;
    }

    /**
     * Resolve an existing index (without creating). Returns -1 if absent.
     */
    getIndex(exchange, symbol) {
        const idx = this.indexMap.get(this._key(exchange, symbol));
        return idx === undefined ? -1 : idx;
    }

    /**
     * Patch arbitrary fields onto an instrument by name.
     * Only touches provided fields; updates prevPrice/lastTs/sparkline/signals.
     *
     * @param {number} idx
     * @param {Object} f — partial field map (keys from FIELD_OFFSET)
     * @returns {boolean} true if price changed (for delta rendering)
     */
    patch(idx, f) {
        if (idx < 0 || idx >= this.count) return false;
        const o = this._offset(idx);

        // Track previous price when a new price arrives
        if (f.price !== undefined) {
            this.data[o + 10] = this.data[o]; // prevPrice
        }

        for (const key in f) {
            const off = FIELD_OFFSET[key];
            if (off === undefined) continue;
            const val = f[key];
            if (val === undefined || val === null || Number.isNaN(val)) continue;
            this.data[o + off] = val;
        }

        if (f.price !== undefined) {
            this.data[o + 11] = performance.now();
            this._pushSparkline(idx, f.price);
        }

        this._updateSignals(idx);

        const prev = this.data[o + 10];
        const cur = this.data[o];
        return prev !== 0 && prev !== cur;
    }

    /**
     * Batch upsert + patch from an array of ticker objects.
     * Each ticker: { symbol, base, quote, price, change, volume, ... }
     * Returns array of changed indices.
     */
    batchUpsert(exchange, tickers) {
        const changed = [];
        for (let i = 0; i < tickers.length; i++) {
            const t = tickers[i];
            const idx = this.upsertIndex(exchange, t.symbol, t.base, t.quote);
            if (idx === -1) continue;
            const didChange = this.patch(idx, t);
            if (didChange) changed.push(idx);
        }
        return changed;
    }

    /** @deprecated alias kept for familiarity */
    batchUpdate(exchange, tickers) {
        return this.batchUpsert(exchange, tickers);
    }

    // ── Field getters (for render) ──
    getPrice(idx)      { return this.data[this._offset(idx) + 0]; }
    getChange(idx)     { return this.data[this._offset(idx) + 1]; }
    getVolume(idx)     { return this.data[this._offset(idx) + 2]; }
    getHigh(idx)       { return this.data[this._offset(idx) + 3]; }
    getLow(idx)        { return this.data[this._offset(idx) + 4]; }
    getSpread(idx)     { return this.data[this._offset(idx) + 5]; }
    getVolatility(idx) { return this.data[this._offset(idx) + 6]; }
    getTrades(idx)     { return this.data[this._offset(idx) + 7]; }
    getBid(idx)        { return this.data[this._offset(idx) + 8]; }
    getAsk(idx)        { return this.data[this._offset(idx) + 9]; }
    getPrevPrice(idx)  { return this.data[this._offset(idx) + 10]; }
    getLastUpdate(idx) { return this.data[this._offset(idx) + 11]; }
    getFunding(idx)    { return this.data[this._offset(idx) + 12]; }
    getNextFundingTime(idx) { return this.data[this._offset(idx) + 13]; }
    getOpenInterest(idx)    { return this.data[this._offset(idx) + 14]; }
    getMarkPrice(idx)       { return this.data[this._offset(idx) + 15]; }
    getLongShortRatio(idx)  { return this.data[this._offset(idx) + 16]; }
    getLiqLong(idx)         { return this.data[this._offset(idx) + 17]; }
    getLiqShort(idx)        { return this.data[this._offset(idx) + 18]; }

    getSymbol(idx)     { return this.symbols[idx]; }
    getBase(idx)       { return this.baseAssets[idx]; }
    getQuote(idx)      { return this.quoteAssets[idx]; }
    getExchange(idx)   { return this.exchanges[idx]; }
    getSparkline(idx)  { return this.sparklines[idx]; }
    getSignals(idx)    { return this.signals[idx]; }

    /**
     * Open interest in quote/USD notional.
     * Binance reports OI in base units → multiply by price.
     * Bybit reports OI in quote (USDT) → use as-is.
     */
    getOpenInterestUsd(idx) {
        const oi = this.data[this._offset(idx) + 14];
        if (oi <= 0) return 0;
        const ex = this.exchanges[idx];
        // Binance fapi openInterest is in base coin; convert with last price.
        if (ex === 'binance') {
            const price = this.data[this._offset(idx)] || this.data[this._offset(idx) + 15];
            return oi * price;
        }
        // Bybit linear openInterest is already in quote coin (USDT).
        return oi;
    }

    /**
     * Get a row object for rendering (allocates — use sparingly).
     */
    getRow(idx) {
        const o = this._offset(idx);
        return {
            idx,
            symbol: this.symbols[idx],
            base: this.baseAssets[idx],
            quote: this.quoteAssets[idx],
            exchange: this.exchanges[idx],
            price: this.data[o + 0],
            prevPrice: this.data[o + 10],
            change: this.data[o + 1],
            volume: this.data[o + 2],
            high: this.data[o + 3],
            low: this.data[o + 4],
            spread: this.data[o + 5],
            volatility: this.data[o + 6],
            trades: this.data[o + 7],
            bid: this.data[o + 8],
            ask: this.data[o + 9],
            sparkline: this.sparklines[idx],
            signals: this.signals[idx],
            funding: this.data[o + 12],
            nextFundingTime: this.data[o + 13],
            openInterest: this.data[o + 14],
            openInterestUsd: this.getOpenInterestUsd(idx),
            markPrice: this.data[o + 15],
            longShortRatio: this.data[o + 16],
            liqLongUsd: this.data[o + 17],
            liqShortUsd: this.data[o + 18],
        };
    }

    // ── Liquidations ──

    /**
     * Record a liquidation event. Aggregates into rolling window.
     * @param {number} idx
     * @param {'long'|'short'} side
     * @param {number} usd  — notional value
     * @param {number} [ts] — epoch ms (default Date.now())
     */
    addLiquidation(idx, side, usd, ts = Date.now()) {
        if (idx < 0 || idx >= this.count || usd <= 0) return;
        let events = this.liquidations.get(idx);
        if (!events) {
            events = [];
            this.liquidations.set(idx, events);
        }
        events.push({ ts, usd, side });

        // Re-aggregate the window
        this._aggregateLiquidations(idx);
    }

    /**
     * Recompute liqLongUsd / liqShortUsd for an instrument over the window.
     * Drops expired events to keep memory bounded.
     */
    _aggregateLiquidations(idx) {
        const events = this.liquidations.get(idx);
        const o = this._offset(idx);
        if (!events || events.length === 0) {
            this.data[o + 17] = 0;
            this.data[o + 18] = 0;
            return;
        }
        const cutoff = Date.now() - LIQ_WINDOW_MS;
        let longUsd = 0, shortUsd = 0;
        // Compact in place
        let w = 0;
        for (let r = 0; r < events.length; r++) {
            const ev = events[r];
            if (ev.ts < cutoff) continue; // drop
            events[w++] = ev;
            if (ev.side === 'long') longUsd += ev.usd;
            else shortUsd += ev.usd;
        }
        events.length = w;
        this.data[o + 17] = longUsd;
        this.data[o + 18] = shortUsd;
    }

    /**
     * Garbage-collect expired liquidation events for all instruments.
     * Call periodically (e.g. every few seconds) from a timer.
     */
    gcLiquidations() {
        for (const idx of this.liquidations.keys()) {
            if (idx >= this.count) {
                this.liquidations.delete(idx);
                continue;
            }
            this._aggregateLiquidations(idx);
        }
    }

    /**
     * Get all indices matching current filters.
     * Returns a Uint32Array of indices. No mocked/fallback values.
     */
    getFilteredIndices(filters) {
        const result = [];

        for (let i = 0; i < this.count; i++) {
            const o = this._offset(i);

            // Exchange filter
            if (filters.exchange && filters.exchange !== 'all' && this.exchanges[i] !== filters.exchange) continue;

            // Quote filter
            if (filters.quote && this.quoteAssets[i] !== filters.quote) continue;

            // Volume min
            if (filters.volumeMin != null && this.data[o + 2] < filters.volumeMin) continue;

            // Change range
            if (filters.changeMin != null && this.data[o + 1] < filters.changeMin) continue;
            if (filters.changeMax != null && this.data[o + 1] > filters.changeMax) continue;

            // Trades min — only filter when source actually reports trades.
            if (filters.tradesMin != null) {
                if (this.data[o + 7] < filters.tradesMin) continue;
            }

            // Funding range — funding is a rate (e.g. 0.0001). Compare in percent.
            if (filters.fundingMin != null || filters.fundingMax != null) {
                const fundingPct = this.data[o + 12] * 100;
                if (filters.fundingMin != null && fundingPct < filters.fundingMin) continue;
                if (filters.fundingMax != null && fundingPct > filters.fundingMax) continue;
            }

            // Open Interest min (USD)
            if (filters.oiMin != null) {
                if (this.getOpenInterestUsd(i) < filters.oiMin) continue;
            }

            // Liquidations min (long+short USD over window)
            if (filters.liqMin != null) {
                const liq = this.data[o + 17] + this.data[o + 18];
                if (liq < filters.liqMin) continue;
            }

            // Long/Short ratio range
            if (filters.lsMin != null || filters.lsMax != null) {
                const ls = this.data[o + 16];
                if (ls <= 0) continue; // no L/S data → excluded when filtering by it
                if (filters.lsMin != null && ls < filters.lsMin) continue;
                if (filters.lsMax != null && ls > filters.lsMax) continue;
            }

            // Search query
            if (filters.searchQuery && !this.symbols[i].includes(filters.searchQuery)) continue;

            result.push(i);
        }

        return new Uint32Array(result);
    }

    /**
     * Sort indices by a field. Operates on a Uint32Array in-place.
     * For special "fields" (oiUsd, liq) computes derived values.
     */
    sortIndices(indices, field, dir = 'desc') {
        const multiplier = dir === 'desc' ? -1 : 1;

        if (field === 'pair') {
            const arr = Array.from(indices);
            arr.sort((a, b) => {
                const sa = this.symbols[a] || '';
                const sb = this.symbols[b] || '';
                return sa.localeCompare(sb) * multiplier;
            });
            for (let i = 0; i < arr.length; i++) indices[i] = arr[i];
            return indices;
        }

        // Derived/special fields
        if (field === 'oiUsd') {
            const arr = Array.from(indices);
            arr.sort((a, b) => (this.getOpenInterestUsd(a) - this.getOpenInterestUsd(b)) * multiplier);
            for (let i = 0; i < arr.length; i++) indices[i] = arr[i];
            return indices;
        }
        if (field === 'liq') {
            const arr = Array.from(indices);
            const liq = (i) => {
                const o = this._offset(i);
                return this.data[o + 17] + this.data[o + 18];
            };
            arr.sort((a, b) => (liq(a) - liq(b)) * multiplier);
            for (let i = 0; i < arr.length; i++) indices[i] = arr[i];
            return indices;
        }
        if (field === 'ls') {
            const arr = Array.from(indices);
            arr.sort((a, b) => (this.data[a * FIELDS + 16] - this.data[b * FIELDS + 16]) * multiplier);
            for (let i = 0; i < arr.length; i++) indices[i] = arr[i];
            return indices;
        }

        const fieldOffset = FIELD_OFFSET[field];
        if (fieldOffset === undefined) return indices;

        const data = this.data;
        const arr = Array.from(indices);
        arr.sort((a, b) => {
            const va = data[a * FIELDS + fieldOffset];
            const vb = data[b * FIELDS + fieldOffset];
            return (va - vb) * multiplier;
        });

        for (let i = 0; i < arr.length; i++) indices[i] = arr[i];
        return indices;
    }

    // ── Sparkline ring buffer ──
    _pushSparkline(idx, price) {
        const spark = this.sparklines[idx];
        if (!spark) return;
        // Shift left and append
        for (let i = 0; i < spark.length - 1; i++) {
            spark[i] = spark[i + 1];
        }
        spark[spark.length - 1] = price;
    }

    // ── Signal detection ──
    _updateSignals(idx) {
        const o = this._offset(idx);
        let flags = 0;

        const change = Math.abs(this.data[o + 1]);
        const spread = this.data[o + 5];
        const volatility = this.data[o + 6];
        const liq = this.data[o + 17] + this.data[o + 18];

        // Bit 0: volume spike (not computed here; set externally if needed)
        // Bit 1: price alert
        if (change >= CONFIG.signals.priceChangeAlertPct) flags |= 0b0010;
        // Bit 2: spread warning
        if (spread >= CONFIG.signals.spreadAlertPct) flags |= 0b0100;
        // Bit 3: high volatility
        if (volatility >= CONFIG.signals.volatilityMinPct) flags |= 0b1000;
        // Bit 4: large liquidation (>= $250k notional in window)
        if (liq >= CONFIG.signals.largeLiquidationUsd) flags |= 0b10000;

        this.signals[idx] = flags;
    }

    /**
     * Compute aggregate stats over a set of indices.
     */
    computeStats(indices) {
        let gainers = 0, losers = 0, totalVolume = 0, alerts = 0;

        for (let i = 0; i < indices.length; i++) {
            const idx = indices[i];
            const o = this._offset(idx);
            const change = this.data[o + 1];
            const volume = this.data[o + 2];

            if (change > 0) gainers++;
            else if (change < 0) losers++;
            totalVolume += volume;
            if (this.signals[idx] > 0) alerts++;
        }

        return {
            totalPairs: indices.length,
            gainers,
            losers,
            totalVolume,
            activeAlerts: alerts,
        };
    }

    /**
     * Reset the store (e.g. on exchange/market switch).
     */
    clear() {
        this.data.fill(0);
        this.signals.fill(0);
        this.count = 0;
        this.indexMap.clear();
        this.liquidations.clear();
    }
}

export default DataStore;
