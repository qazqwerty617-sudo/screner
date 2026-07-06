/* ============================================================
   CryptoScalp — Reactive State
   ============================================================
   Lightweight reactive state with subscription support.
   No frameworks — raw speed.
   ============================================================ */

/**
 * @typedef {Object} AppState
 */
const _state = {
    currentTab: 'screener',
    exchange: 'binance',
    marketType: 'futures',
    quote: 'USDT',
    timeframe: '5m',

    filters: {
        volumeMin: null,
        changeMin: null,
        changeMax: null,
        tradesMin: null,
        fundingMin: null,
        fundingMax: null,
    },

    sortBy: 'volume',
    sortDir: 'desc',
    searchQuery: '',

    page: 1,
    pageSize: 50,
    totalItems: 0,

    isConnected: false,
    lastUpdateTs: 0,
    updateRate: 0,   // updates per second

    watchlist: new Set(),

    // Stats
    stats: {
        totalPairs: 0,
        gainers: 0,
        losers: 0,
        totalVolume: 0,
        activeAlerts: 0,
    },
};

// ── Subscribers ──
const _listeners = new Map();       // key → Set<callback>
const _globalListeners = new Set();  // listen to all changes

/**
 * Get current state (read-only shallow copy for safety).
 * For hot-path, use `raw()` to avoid copy overhead.
 */
export function get(key) {
    if (key === undefined) return { ..._state };
    return _state[key];
}

/**
 * Direct reference — no copy. Use in hot paths (render loops).
 * ⚠️ Do NOT mutate directly — use `set()`.
 */
export function raw() {
    return _state;
}

/**
 * Set state value(s) and notify subscribers.
 * @param {string|Object} keyOrObj — single key or { key: value, ... }
 * @param {*} [value]
 */
export function set(keyOrObj, value) {
    const changes = {};

    if (typeof keyOrObj === 'string') {
        if (_state[keyOrObj] === value) return;
        _state[keyOrObj] = value;
        changes[keyOrObj] = value;
    } else {
        // Batch update
        for (const [k, v] of Object.entries(keyOrObj)) {
            if (_state[k] !== v) {
                _state[k] = v;
                changes[k] = v;
            }
        }
        if (Object.keys(changes).length === 0) return;
    }

    // Notify key-specific listeners
    for (const key of Object.keys(changes)) {
        const subs = _listeners.get(key);
        if (subs) {
            for (const cb of subs) {
                cb(changes[key], key);
            }
        }
    }

    // Notify global listeners
    for (const cb of _globalListeners) {
        cb(changes);
    }
}

/**
 * Subscribe to specific state key changes.
 * @param {string} key
 * @param {Function} callback — (newValue, key) => void
 * @returns {Function} unsubscribe
 */
export function subscribe(key, callback) {
    if (!_listeners.has(key)) {
        _listeners.set(key, new Set());
    }
    _listeners.get(key).add(callback);
    return () => _listeners.get(key)?.delete(callback);
}

/**
 * Subscribe to all state changes.
 * @param {Function} callback — (changedKeys) => void
 * @returns {Function} unsubscribe
 */
export function subscribeAll(callback) {
    _globalListeners.add(callback);
    return () => _globalListeners.delete(callback);
}

/**
 * Batch multiple state mutations, notifying only once at the end.
 * @param {Function} fn — receives mutable state reference
 */
export function batch(fn) {
    const snapshot = JSON.stringify(_state);
    fn(_state);
    const newSnapshot = JSON.stringify(_state);

    if (snapshot !== newSnapshot) {
        // Find changed keys (simple diff)
        const oldState = JSON.parse(snapshot);
        const changes = {};
        for (const key of Object.keys(_state)) {
            if (JSON.stringify(_state[key]) !== JSON.stringify(oldState[key])) {
                changes[key] = _state[key];
            }
        }

        for (const key of Object.keys(changes)) {
            const subs = _listeners.get(key);
            if (subs) {
                for (const cb of subs) cb(changes[key], key);
            }
        }

        for (const cb of _globalListeners) cb(changes);
    }
}

/**
 * Toggle a symbol in the watchlist.
 */
export function toggleWatchlist(symbol) {
    if (_state.watchlist.has(symbol)) {
        _state.watchlist.delete(symbol);
    } else {
        _state.watchlist.add(symbol);
    }
    // Notify
    const subs = _listeners.get('watchlist');
    if (subs) for (const cb of subs) cb(_state.watchlist, 'watchlist');
    for (const cb of _globalListeners) cb({ watchlist: _state.watchlist });
}

export default { get, raw, set, subscribe, subscribeAll, batch, toggleWatchlist };
