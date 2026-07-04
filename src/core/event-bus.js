/* ============================================================
   CryptoScalp — Event Bus
   ============================================================
   Ultra-lightweight pub/sub for decoupled module communication.
   ============================================================ */

const _channels = new Map();

/**
 * Subscribe to an event.
 * @param {string} event
 * @param {Function} handler
 * @param {Object} [options]
 * @param {boolean} [options.once=false] — auto-unsubscribe after first call
 * @returns {Function} unsubscribe
 */
export function on(event, handler, options = {}) {
    if (!_channels.has(event)) {
        _channels.set(event, []);
    }

    const entry = { handler, once: !!options.once };
    _channels.get(event).push(entry);

    return () => off(event, handler);
}

/**
 * Subscribe once.
 */
export function once(event, handler) {
    return on(event, handler, { once: true });
}

/**
 * Unsubscribe a specific handler.
 */
export function off(event, handler) {
    const subs = _channels.get(event);
    if (!subs) return;
    const idx = subs.findIndex(e => e.handler === handler);
    if (idx !== -1) subs.splice(idx, 1);
    if (subs.length === 0) _channels.delete(event);
}

/**
 * Emit an event with data.
 * @param {string} event
 * @param {*} data
 */
export function emit(event, data) {
    const subs = _channels.get(event);
    if (!subs || subs.length === 0) return;

    // Iterate in reverse so removing `once` entries doesn't skip
    for (let i = subs.length - 1; i >= 0; i--) {
        const entry = subs[i];
        entry.handler(data);
        if (entry.once) {
            subs.splice(i, 1);
        }
    }

    if (subs.length === 0) _channels.delete(event);
}

/**
 * Remove all handlers for an event, or all events.
 */
export function clear(event) {
    if (event) {
        _channels.delete(event);
    } else {
        _channels.clear();
    }
}

// ── Event name constants ──
export const Events = {
    // Data flow
    WS_CONNECTED: 'ws:connected',
    WS_DISCONNECTED: 'ws:disconnected',
    WS_MESSAGE: 'ws:message',
    WS_ERROR: 'ws:error',

    // Data processing
    DATA_UPDATED: 'data:updated',
    DATA_SORTED: 'data:sorted',
    DATA_FILTERED: 'data:filtered',
    DATA_BATCH_READY: 'data:batchReady',

    // Rendering
    RENDER_REQUEST: 'render:request',
    RENDER_COMPLETE: 'render:complete',
    SCROLL_CHANGED: 'scroll:changed',

    // UI actions
    FILTER_APPLIED: 'filter:applied',
    FILTER_RESET: 'filter:reset',
    SEARCH_CHANGED: 'search:changed',
    SORT_CHANGED: 'sort:changed',
    TAB_CHANGED: 'tab:changed',
    PAGE_CHANGED: 'page:changed',
    WATCHLIST_TOGGLED: 'watchlist:toggled',

    // Signals
    SIGNAL_TRIGGERED: 'signal:triggered',
    ALERT_NEW: 'alert:new',

    // Performance
    PERF_FPS_UPDATE: 'perf:fps',
    PERF_SLOW_FRAME: 'perf:slowFrame',
};

export default { on, once, off, emit, clear, Events };
