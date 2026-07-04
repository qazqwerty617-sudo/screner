/* ============================================================
   CryptoScalp — WebSocket Manager
   ============================================================
   High-performance WS with auto-reconnect, message buffering,
   and rAF-synced flush for zero main-thread blocking.
   ============================================================ */

import { CONFIG } from '../config.js';
import { emit, Events } from '../core/event-bus.js';

export class WSManager {
    constructor() {
        /** @type {WebSocket|null} */
        this.ws = null;
        this.exchange = null;
        this.url = '';

        // Reconnect state
        this._reconnectAttempt = 0;
        this._reconnectTimer = null;
        this._intentionalClose = false;

        // Message buffer — accumulate, flush on rAF
        this._buffer = [];
        this._flushScheduled = false;

        // Heartbeat
        this._heartbeatTimer = null;
        this._lastPong = 0;

        // Metrics
        this.messagesReceived = 0;
        this.bytesReceived = 0;
        this.lastMessageTs = 0;   // performance.now() of last received message

        // Bound handlers (avoid re-bind on reconnect)
        this._onOpen = this._handleOpen.bind(this);
        this._onClose = this._handleClose.bind(this);
        this._onError = this._handleError.bind(this);
        this._onMessage = this._handleMessage.bind(this);
    }

    /**
     * Connect to an exchange WebSocket stream.
     * @param {string} exchangeKey — 'binance' | 'bybit' | 'okx'
     * @param {string} [customUrl] — override URL
     */
    connect(exchangeKey, customUrl) {
        this.disconnect();

        this.exchange = exchangeKey;
        const exchangeConfig = CONFIG.exchanges[exchangeKey];
        if (!exchangeConfig && !customUrl) {
            console.error('[WS] Unknown exchange:', exchangeKey);
            return;
        }

        this.url = customUrl || exchangeConfig.wsBase;
        this._intentionalClose = false;
        this._reconnectAttempt = 0;

        this._connect();
    }

    /**
     * Disconnect and stop reconnecting.
     */
    disconnect() {
        this._intentionalClose = true;
        clearTimeout(this._reconnectTimer);
        clearInterval(this._heartbeatTimer);
        this._reconnectTimer = null;
        this._heartbeatTimer = null;

        if (this.ws) {
            this.ws.removeEventListener('open', this._onOpen);
            this.ws.removeEventListener('close', this._onClose);
            this.ws.removeEventListener('error', this._onError);
            this.ws.removeEventListener('message', this._onMessage);

            if (this.ws.readyState === WebSocket.OPEN ||
                this.ws.readyState === WebSocket.CONNECTING) {
                this.ws.close(1000, 'intentional');
            }
            this.ws = null;
        }

        emit(Events.WS_DISCONNECTED, { exchange: this.exchange });
    }

    /**
     * Send a message (JSON serialized).
     */
    send(data) {
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            this.ws.send(typeof data === 'string' ? data : JSON.stringify(data));
        }
    }

    /**
     * Subscribe to specific streams (exchange-specific format).
     */
    subscribe(streams) {
        if (this.exchange === 'binance') {
            this.send({
                method: 'SUBSCRIBE',
                params: streams,
                id: Date.now(),
            });
        } else if (this.exchange === 'bybit') {
            this.send({
                op: 'subscribe',
                args: streams,
            });
        } else if (this.exchange === 'okx') {
            this.send({
                op: 'subscribe',
                args: streams.map(s => typeof s === 'object' ? s : { channel: s }),
            });
        }
    }

    /**
     * Unsubscribe from specific streams.
     */
    unsubscribe(streams) {
        if (this.exchange === 'binance') {
            this.send({
                method: 'UNSUBSCRIBE',
                params: streams,
                id: Date.now(),
            });
        } else if (this.exchange === 'bybit') {
            this.send({
                op: 'unsubscribe',
                args: streams,
            });
        } else if (this.exchange === 'okx') {
            this.send({
                op: 'unsubscribe',
                args: streams.map(s => typeof s === 'object' ? s : { channel: s }),
            });
        }
    }

    // ── Private ──

    _connect() {
        try {
            console.log(`[WS] Connecting to ${this.exchange}: ${this.url}`);
            this.ws = new WebSocket(this.url);

            this.ws.addEventListener('open', this._onOpen);
            this.ws.addEventListener('close', this._onClose);
            this.ws.addEventListener('error', this._onError);
            this.ws.addEventListener('message', this._onMessage);
        } catch (err) {
            console.error('[WS] Connection error:', err);
            this._scheduleReconnect();
        }
    }

    _handleOpen() {
        console.log(`[WS] Connected to ${this.exchange}`);
        this._reconnectAttempt = 0;
        this._lastPong = Date.now();

        emit(Events.WS_CONNECTED, { exchange: this.exchange });

        // Start heartbeat
        this._startHeartbeat();
    }

    _handleClose(event) {
        console.log(`[WS] Disconnected: code=${event.code} reason=${event.reason}`);
        clearInterval(this._heartbeatTimer);

        emit(Events.WS_DISCONNECTED, { exchange: this.exchange, code: event.code });

        if (!this._intentionalClose) {
            this._scheduleReconnect();
        }
    }

    _handleError(event) {
        console.error('[WS] Error:', event);
        emit(Events.WS_ERROR, { exchange: this.exchange, error: event });
    }

    _handleMessage(event) {
        this.messagesReceived++;
        this.bytesReceived += event.data.length || 0;
        this.lastMessageTs = performance.now();

        // Buffer the raw message
        if (this._buffer.length < CONFIG.ws.maxBufferSize) {
            this._buffer.push(event.data);
        }

        // Schedule rAF flush if not already scheduled
        if (!this._flushScheduled) {
            this._flushScheduled = true;
            requestAnimationFrame(() => this._flushBuffer());
        }
    }

    /**
     * Flush buffered messages in a single frame.
     * Unwraps Binance combined-stream envelopes { stream, data }
     * into individual payload objects tagged with their stream name.
     */
    _flushBuffer() {
        this._flushScheduled = false;

        if (this._buffer.length === 0) return;

        const messages = this._buffer;
        this._buffer = [];

        const parsed = [];
        for (let i = 0; i < messages.length; i++) {
            try {
                const data = JSON.parse(messages[i]);
                // Binance combined stream envelope: { stream: "...", data: {...} }
                if (data && typeof data.stream === 'string' && data.data !== undefined) {
                    const payload = data.data;
                    payload.__stream = data.stream; // tag for routing in app.js
                    parsed.push(payload);
                } else {
                    parsed.push(data);
                }
            } catch (e) {
                // Skip unparseable messages
            }
        }

        if (parsed.length > 0) {
            emit(Events.WS_MESSAGE, {
                exchange: this.exchange,
                messages: parsed,
                count: parsed.length,
            });
        }
    }

    // ── Reconnect ──
    _scheduleReconnect() {
        if (this._intentionalClose) return;

        this._reconnectAttempt++;
        const baseMs = CONFIG.ws.reconnectBaseMs;
        const maxMs = CONFIG.ws.reconnectMaxMs;
        const multiplier = CONFIG.ws.reconnectMultiplier;

        const delay = Math.min(
            baseMs * Math.pow(multiplier, this._reconnectAttempt - 1),
            maxMs
        );

        console.log(`[WS] Reconnecting in ${Math.round(delay)}ms (attempt ${this._reconnectAttempt})`);

        this._reconnectTimer = setTimeout(() => {
            this._connect();
        }, delay);
    }

    // ── Heartbeat ──
    _startHeartbeat() {
        clearInterval(this._heartbeatTimer);

        this._heartbeatTimer = setInterval(() => {
            if (this.ws && this.ws.readyState === WebSocket.OPEN) {
                // Binance uses pong frames automatically
                // For others, send a ping
                if (this.exchange === 'bybit') {
                    this.send({ op: 'ping' });
                } else if (this.exchange === 'okx') {
                    this.ws.send('ping');
                }
            }
        }, CONFIG.ws.heartbeatIntervalMs);
    }

    /**
     * Get connection stats.
     */
    getStats() {
        return {
            exchange: this.exchange,
            connected: this.ws?.readyState === WebSocket.OPEN,
            messagesReceived: this.messagesReceived,
            bytesReceived: this.bytesReceived,
            reconnectAttempt: this._reconnectAttempt,
            bufferSize: this._buffer.length,
            // ms since last message — a live proxy for stream freshness
            msSinceLastMsg: this.lastMessageTs ? (performance.now() - this.lastMessageTs) : Infinity,
        };
    }
}

export default WSManager;
