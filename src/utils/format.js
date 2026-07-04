/* ============================================================
   CryptoScalp — Formatting Utilities
   ============================================================
   High-speed number formatting without Intl.NumberFormat.
   Uses pre-computed lookup tables for maximum throughput.
   ============================================================ */

// ── Price formatting with smart precision ──
const _priceCache = new Map();
const PRICE_CACHE_MAX = 2000;

/**
 * Format price with adaptive precision.
 * Prices > 1000   → 2 decimals   (65432.10)
 * Prices > 1      → 4 decimals   (1.2345)
 * Prices > 0.01   → 6 decimals   (0.012345)
 * Prices < 0.01   → 8 decimals   (0.00001234)
 */
export function formatPrice(price) {
    if (price === null || price === undefined || isNaN(price)) return '—';

    // Cache hit
    const key = price;
    const cached = _priceCache.get(key);
    if (cached !== undefined) return cached;

    let result;
    const abs = Math.abs(price);

    if (abs >= 1000) {
        result = price.toFixed(2);
    } else if (abs >= 1) {
        result = price.toFixed(4);
    } else if (abs >= 0.01) {
        result = price.toFixed(6);
    } else {
        result = price.toFixed(8);
    }

    // Evict oldest if cache is full
    if (_priceCache.size >= PRICE_CACHE_MAX) {
        const firstKey = _priceCache.keys().next().value;
        _priceCache.delete(firstKey);
    }
    _priceCache.set(key, result);
    return result;
}

/**
 * Format percentage change.
 * Returns "+2.45%" or "-1.23%"
 */
export function formatPercent(value) {
    if (value === null || value === undefined || isNaN(value)) return '—';
    const sign = value >= 0 ? '+' : '';
    return `${sign}${value.toFixed(2)}%`;
}

// ── Volume formatting with suffixes ──
const SUFFIXES = ['', 'K', 'M', 'B', 'T'];
const THRESHOLDS = [1, 1e3, 1e6, 1e9, 1e12];

/**
 * Format large numbers with K/M/B/T suffixes.
 * 1234      → "1.23K"
 * 1234567   → "1.23M"
 * 1234567890 → "1.23B"
 */
export function formatVolume(value) {
    if (value === null || value === undefined || isNaN(value)) return '—';
    if (value === 0) return '0';

    const abs = Math.abs(value);
    let idx = 0;
    for (let i = THRESHOLDS.length - 1; i >= 0; i--) {
        if (abs >= THRESHOLDS[i]) {
            idx = i;
            break;
        }
    }

    if (idx === 0) return value.toFixed(2);

    const scaled = value / THRESHOLDS[idx];
    // More precision for smaller numbers
    const decimals = abs >= THRESHOLDS[idx] * 100 ? 1 : 2;
    return `${scaled.toFixed(decimals)}${SUFFIXES[idx]}`;
}

/**
 * Format number with dollar sign.
 */
export function formatUSD(value) {
    if (value === null || value === undefined || isNaN(value)) return '—';
    return `$${formatVolume(value)}`;
}

/**
 * Format integer with thousand separators.
 * 1234567 → "1 234 567"
 * Uses manual approach (faster than toLocaleString).
 */
export function formatInt(value) {
    if (value === null || value === undefined || isNaN(value)) return '—';
    const str = Math.round(value).toString();
    const len = str.length;
    if (len <= 3) return str;

    let result = '';
    let count = 0;
    for (let i = len - 1; i >= 0; i--) {
        if (count > 0 && count % 3 === 0) {
            result = ' ' + result;
        }
        result = str[i] + result;
        count++;
    }
    return result;
}

/**
 * Format spread as basis points or percentage.
 */
export function formatSpread(value) {
    if (value === null || value === undefined || isNaN(value)) return '—';
    return `${value.toFixed(3)}%`;
}

/**
 * Time ago formatter.
 * @param {number} timestampMs
 * @returns {string} "2s", "5m", "1h"
 */
export function timeAgo(timestampMs) {
    const diff = Date.now() - timestampMs;
    if (diff < 1000) return 'now';
    if (diff < 60_000) return `${Math.floor(diff / 1000)}s`;
    if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m`;
    if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h`;
    return `${Math.floor(diff / 86_400_000)}d`;
}

/**
 * Clear price cache (call on pair change to free memory).
 */
export function clearCaches() {
    _priceCache.clear();
}

export default {
    formatPrice,
    formatPercent,
    formatVolume,
    formatUSD,
    formatInt,
    formatSpread,
    timeAgo,
    clearCaches,
};
