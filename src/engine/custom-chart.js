/* ============================================================
   CryptoScalp — Pro Canvas Chart Engine v2
   ============================================================
   - 60fps requestAnimationFrame render loop (draws only when dirty)
   - Sub-pixel precision with devicePixelRatio scaling
   - Candlestick bodies + wicks with rounded half-pixel alignment
   - Volume bars with gradient opacity
   - Horizontal grid with adaptive nice-number step
   - Price scale on right axis with current-price marker
   - Time axis at bottom with adaptive date/time labels
   - Crosshair with floating OHLCV tooltip
   - Current price dashed line
   - EMA(9) + EMA(21) overlay lines
   - Mouse wheel zoom + drag pan
   - Pinch-to-zoom on touch devices
   ============================================================ */

const DPR = Math.min(window.devicePixelRatio || 1, 2);

/* ── Nice-number helper for grid steps ── */
function _niceNum(range, round) {
    const exp = Math.floor(Math.log10(range));
    const frac = range / Math.pow(10, exp);
    let nice;
    if (round) {
        if (frac < 1.5) nice = 1;
        else if (frac < 3) nice = 2;
        else if (frac < 7) nice = 5;
        else nice = 10;
    } else {
        if (frac <= 1) nice = 1;
        else if (frac <= 2) nice = 2;
        else if (frac <= 5) nice = 5;
        else nice = 10;
    }
    return nice * Math.pow(10, exp);
}

/* ── Compute EMA in-place ── */
function _computeEMA(candles, period, key = 'close') {
    const k = 2 / (period + 1);
    const out = new Float64Array(candles.length);
    if (candles.length === 0) return out;
    out[0] = candles[0][key];
    for (let i = 1; i < candles.length; i++) {
        out[i] = candles[i][key] * k + out[i - 1] * (1 - k);
    }
    return out;
}

/* ── Pixel-snap helper for crisp 1px lines ── */
function _snap(v) {
    return (Math.round(v * DPR) + 0.5) / DPR;
}

export class CustomChart {
    /**
     * @param {HTMLCanvasElement} canvas
     * @param {Object} [options]
     */
    constructor(canvas, options = {}) {
        this.canvas = canvas;
        this.ctx = canvas.getContext('2d', { alpha: false });
        this.opts = {
            bgColor: '#0b0b10',
            gridColor: '#161622',
            gridTextColor: '#444455',
            upColor: '#00c853',
            downColor: '#ff1744',
            upColorDim: 'rgba(0,200,83,0.12)',
            downColorDim: 'rgba(255,23,68,0.12)',
            ema9Color: 'rgba(255,179,0,0.65)',
            ema21Color: 'rgba(139,92,246,0.55)',
            crosshairColor: 'rgba(255,255,255,0.18)',
            priceLineColor: 'rgba(255,179,0,0.55)',
            priceLineBg: 'rgba(255,179,0,0.12)',
            fontMono: '10px JetBrains Mono, Cascadia Code, monospace',
            fontSmall: '9px JetBrains Mono, Cascadia Code, monospace',
            ...options,
        };

        // ── Data ──
        this.candles = [];       // { time, open, high, low, close, volume }
        this.ema9 = null;        // Float64Array
        this.ema21 = null;       // Float64Array
        this.symbol = '';
        this.timeframe = '5m';

        // ── Layout ──
        this.width = 0;
        this.height = 0;
        this.rightMargin = 64;   // price scale width
        this.bottomMargin = 22;  // time scale height
        this.topPadding = 28;    // HUD area

        // ── Zoom / Pan ──
        this.candleW = 7;        // body width (px)
        this.gap = 2;            // spacing between candles
        this.scrollOff = 0;      // px offset from right edge

        // ── Interaction ──
        this._dragging = false;
        this._dragX0 = 0;
        this._dragOff0 = 0;
        this._mouseX = -1;
        this._mouseY = -1;
        this._showCross = false;

        // ── rAF ──
        this._dirty = true;
        this._rafId = 0;

        this._bindEvents();
        this._tick = this._tick.bind(this);
        this._rafId = requestAnimationFrame(this._tick);
    }

    /* ── Public API ─────────────────────────────── */

    setData(symbol, timeframe, candles) {
        this.symbol = symbol.toUpperCase();
        this.timeframe = timeframe;
        this.candles = candles || [];
        this.scrollOff = 0;
        this.candleW = 7;
        this._recomputeEMA();
        this.resize();
    }

    updateLastCandle(price, volume, _isClosed) {
        if (this.candles.length === 0) return;
        const c = this.candles[this.candles.length - 1];
        c.close = price;
        if (price > c.high) c.high = price;
        if (price < c.low) c.low = price;
        c.volume += volume;
        this._recomputeEMA();
        this._dirty = true;
    }

    addCandle(candle) {
        if (this.candles.length > 0) {
            const last = this.candles[this.candles.length - 1];
            if (last.time === candle.time) {
                this.candles[this.candles.length - 1] = candle;
                this._recomputeEMA();
                this._dirty = true;
                return;
            }
        }
        this.candles.push(candle);
        if (this.candles.length > 1500) this.candles.shift();
        this._recomputeEMA();
        this._dirty = true;
    }

    resize() {
        const rect = this.canvas.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) return;
        this.width = rect.width;
        this.height = rect.height;
        this.canvas.width = this.width * DPR;
        this.canvas.height = this.height * DPR;
        this.ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
        this._dirty = true;
    }

    destroy() {
        cancelAnimationFrame(this._rafId);
    }

    /* ── Internal: rAF loop ────────────────────── */

    _tick() {
        if (this._dirty) {
            this._dirty = false;
            this._draw();
        }
        this._rafId = requestAnimationFrame(this._tick);
    }

    _recomputeEMA() {
        if (this.candles.length < 2) { this.ema9 = this.ema21 = null; return; }
        this.ema9 = _computeEMA(this.candles, 9);
        this.ema21 = _computeEMA(this.candles, 21);
    }

    /* ── Main draw ─────────────────────────────── */

    _draw() {
        const { ctx, width: W, height: H, opts } = this;
        if (W === 0 || H === 0) return;

        const cw = this.candleW;
        const step = cw + this.gap;
        const chartW = W - this.rightMargin;
        const chartH = H - this.bottomMargin;

        // Clear
        ctx.fillStyle = opts.bgColor;
        ctx.fillRect(0, 0, W, H);

        if (this.candles.length === 0) {
            ctx.fillStyle = opts.gridTextColor;
            ctx.font = opts.fontMono;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText('Загрузка истории...', chartW / 2, chartH / 2);
            return;
        }

        // ── Visible range ──
        const offCandles = Math.floor(this.scrollOff / step);
        const endIdx = Math.max(0, this.candles.length - 1 - offCandles);
        const fitCount = Math.ceil(chartW / step) + 2;
        const startIdx = Math.max(0, endIdx - fitCount);

        // ── Price / volume range ──
        let minP = Infinity, maxP = -Infinity, maxV = 0;
        for (let i = startIdx; i <= endIdx; i++) {
            const c = this.candles[i];
            if (c.high > maxP) maxP = c.high;
            if (c.low < minP) minP = c.low;
            if (c.volume > maxV) maxV = c.volume;
        }
        if (minP === maxP) { minP -= 1; maxP += 1; }
        const pad = (maxP - minP) * 0.08;
        maxP += pad; minP -= pad;
        const priceRange = maxP - minP;

        // Price ↔ Y helpers
        const volH = Math.min(60, chartH * 0.12);
        const priceH = chartH - volH;
        const toY = (p) => this.topPadding + priceH * (1 - (p - minP) / priceRange);
        const toP = (y) => minP + priceRange * (1 - (y - this.topPadding) / priceH);
        const toVolY = (v) => maxV === 0 ? chartH : chartH - (v / maxV) * volH;

        // Candle X helper (from right)
        const candleX = (i) => {
            const fromRight = this.candles.length - 1 - i;
            return chartW - fromRight * step - this.scrollOff - cw;
        };

        // ── 1) Grid ──
        this._drawGrid(ctx, chartW, chartH, minP, maxP, toY);

        // ── 2) Volume bars ──
        ctx.globalAlpha = 1;
        for (let i = startIdx; i <= endIdx; i++) {
            const c = this.candles[i];
            const x = candleX(i);
            if (x + cw < 0 || x > chartW) continue;
            const vy = toVolY(c.volume);
            const isUp = c.close >= c.open;
            ctx.fillStyle = isUp ? opts.upColorDim : opts.downColorDim;
            ctx.fillRect(x, vy, cw, chartH - vy);
        }

        // ── 3) EMA lines ──
        this._drawEMA(ctx, startIdx, endIdx, chartW, toY, candleX);

        // ── 4) Candlesticks ──
        for (let i = startIdx; i <= endIdx; i++) {
            const c = this.candles[i];
            const x = candleX(i);
            if (x + cw < 0 || x > chartW) continue;

            const isUp = c.close >= c.open;
            const color = isUp ? opts.upColor : opts.downColor;
            const midX = _snap(x + cw / 2);

            // Wick
            ctx.strokeStyle = color;
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(midX, toY(c.high));
            ctx.lineTo(midX, toY(c.low));
            ctx.stroke();

            // Body
            const oY = toY(c.open);
            const cY = toY(c.close);
            const bY = Math.min(oY, cY);
            const bH = Math.max(1, Math.abs(oY - cY));

            if (isUp && bH > 1) {
                // Hollow green candle (stroke only)
                ctx.strokeStyle = color;
                ctx.lineWidth = 1;
                ctx.strokeRect(x + 0.5, bY + 0.5, cw - 1, bH - 1);
            } else {
                ctx.fillStyle = color;
                ctx.fillRect(x, bY, cw, bH);
            }
        }

        // ── 5) Current price line ──
        if (this.candles.length > 0) {
            const lastC = this.candles[this.candles.length - 1];
            const priceY = toY(lastC.close);
            if (priceY > this.topPadding && priceY < chartH) {
                ctx.setLineDash([4, 3]);
                ctx.strokeStyle = opts.priceLineColor;
                ctx.lineWidth = 1;
                ctx.beginPath();
                ctx.moveTo(0, _snap(priceY));
                ctx.lineTo(chartW, _snap(priceY));
                ctx.stroke();
                ctx.setLineDash([]);

                // Price label on right axis
                const isLUp = lastC.close >= lastC.open;
                const lblBg = isLUp ? opts.upColor : opts.downColor;
                const prec = this._prec(lastC.close);
                const lbl = lastC.close.toFixed(prec);
                ctx.font = opts.fontMono;
                const tw = ctx.measureText(lbl).width;
                const lblW = tw + 10;
                const lblH = 16;
                ctx.fillStyle = lblBg;
                ctx.fillRect(chartW, priceY - lblH / 2, lblW, lblH);
                // small arrow
                ctx.beginPath();
                ctx.moveTo(chartW, priceY - 4);
                ctx.lineTo(chartW - 4, priceY);
                ctx.lineTo(chartW, priceY + 4);
                ctx.closePath();
                ctx.fill();
                ctx.fillStyle = '#fff';
                ctx.textAlign = 'left';
                ctx.textBaseline = 'middle';
                ctx.fillText(lbl, chartW + 5, priceY);
            }
        }

        // ── 6) Crosshair ──
        this._drawCrosshair(ctx, chartW, chartH, toP, candleX, startIdx, endIdx);

        // ── 7) HUD ──
        this._drawHUD(ctx, chartW, endIdx);

        // ── 8) Borders ──
        ctx.strokeStyle = '#1a1a2e';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(chartW + 0.5, 0);
        ctx.lineTo(chartW + 0.5, H);
        ctx.moveTo(0, chartH + 0.5);
        ctx.lineTo(W, chartH + 0.5);
        ctx.stroke();
    }

    /* ── Grid ── */
    _drawGrid(ctx, w, h, minP, maxP, toY) {
        const range = maxP - minP;
        const desiredLines = 6;
        const rawStep = range / desiredLines;
        const step = _niceNum(rawStep, true);

        ctx.strokeStyle = this.opts.gridColor;
        ctx.lineWidth = 0.5;
        ctx.fillStyle = this.opts.gridTextColor;
        ctx.font = this.opts.fontSmall;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';

        const first = Math.ceil(minP / step) * step;
        for (let p = first; p <= maxP; p += step) {
            const y = _snap(toY(p));
            if (y < this.topPadding || y > h) continue;
            ctx.beginPath();
            ctx.moveTo(0, y);
            ctx.lineTo(w, y);
            ctx.stroke();

            ctx.fillText(this._formatPrice(p), w + 4, y);
        }
    }

    /* ── EMA overlay ── */
    _drawEMA(ctx, startIdx, endIdx, chartW, toY, candleX) {
        if (!this.ema9 || !this.ema21) return;

        const drawLine = (data, color) => {
            ctx.strokeStyle = color;
            ctx.lineWidth = 1.2;
            ctx.beginPath();
            let first = true;
            for (let i = startIdx; i <= endIdx; i++) {
                const x = candleX(i) + this.candleW / 2;
                if (x < -10 || x > chartW + 10) continue;
                const y = toY(data[i]);
                if (first) { ctx.moveTo(x, y); first = false; }
                else ctx.lineTo(x, y);
            }
            ctx.stroke();
        };

        drawLine(this.ema9, this.opts.ema9Color);
        drawLine(this.ema21, this.opts.ema21Color);
    }

    /* ── Crosshair ── */
    _drawCrosshair(ctx, w, h, toP, candleX, startIdx, endIdx) {
        if (!this._showCross) return;
        const mx = this._mouseX, my = this._mouseY;
        if (mx < 0 || mx > w || my < this.topPadding || my > h) return;

        // Dashed cross
        ctx.strokeStyle = this.opts.crosshairColor;
        ctx.setLineDash([3, 3]);
        ctx.lineWidth = 0.8;
        ctx.beginPath();
        ctx.moveTo(mx, this.topPadding);
        ctx.lineTo(mx, h);
        ctx.moveTo(0, my);
        ctx.lineTo(w, my);
        ctx.stroke();
        ctx.setLineDash([]);

        // Y-axis label
        const hp = toP(my);
        const hpStr = hp.toFixed(this._prec(hp));
        ctx.font = this.opts.fontSmall;
        const tw = ctx.measureText(hpStr).width;
        ctx.fillStyle = '#1c1c2e';
        ctx.fillRect(w, my - 8, tw + 10, 16);
        ctx.strokeStyle = this.opts.crosshairColor;
        ctx.lineWidth = 0.5;
        ctx.strokeRect(w, my - 8, tw + 10, 16);
        ctx.fillStyle = '#ddd';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(hpStr, w + 5, my);

        // X-axis: find hovered candle and show time label
        const step = this.candleW + this.gap;
        let closestIdx = -1;
        let closestDist = Infinity;
        for (let i = startIdx; i <= endIdx; i++) {
            const cx = candleX(i) + this.candleW / 2;
            const d = Math.abs(cx - mx);
            if (d < closestDist) { closestDist = d; closestIdx = i; }
        }
        if (closestIdx >= 0 && closestDist < step * 1.5) {
            const c = this.candles[closestIdx];
            const dt = new Date(c.time);
            const tl = dt.toLocaleString('ru', { hour: '2-digit', minute: '2-digit', month: '2-digit', day: '2-digit' });
            const tw2 = ctx.measureText(tl).width + 10;
            const lx = Math.max(0, Math.min(w - tw2, mx - tw2 / 2));
            ctx.fillStyle = '#1c1c2e';
            ctx.fillRect(lx, h, tw2, this.bottomMargin);
            ctx.strokeStyle = this.opts.crosshairColor;
            ctx.strokeRect(lx, h, tw2, this.bottomMargin);
            ctx.fillStyle = '#ddd';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(tl, lx + tw2 / 2, h + this.bottomMargin / 2);

            // Store hovered candle for HUD
            this._hoveredIdx = closestIdx;
        } else {
            this._hoveredIdx = -1;
        }
    }

    /* ── HUD (OHLCV header) ── */
    _drawHUD(ctx, w, _endIdx) {
        if (this.candles.length === 0) return;
        const c = (this._showCross && this._hoveredIdx >= 0 && this._hoveredIdx < this.candles.length)
            ? this.candles[this._hoveredIdx]
            : this.candles[this.candles.length - 1];

        const prec = this._prec(c.close);
        const isUp = c.close >= c.open;
        const col = isUp ? this.opts.upColor : this.opts.downColor;

        ctx.font = this.opts.fontMono;
        ctx.textBaseline = 'middle';
        ctx.textAlign = 'left';

        let x = 8;
        const y = 14;

        // Symbol
        ctx.fillStyle = '#999';
        ctx.fillText(this.symbol, x, y);
        x += ctx.measureText(this.symbol + '  ').width;

        // TF
        ctx.fillStyle = '#666';
        ctx.fillText(this.timeframe, x, y);
        x += ctx.measureText(this.timeframe + '   ').width;

        // OHLCV
        const items = [
            { l: 'O', v: c.open.toFixed(prec) },
            { l: 'H', v: c.high.toFixed(prec) },
            { l: 'L', v: c.low.toFixed(prec) },
            { l: 'C', v: c.close.toFixed(prec) },
            { l: 'V', v: this._fmtVol(c.volume) },
        ];

        for (const item of items) {
            ctx.fillStyle = '#555';
            ctx.fillText(item.l + ':', x, y);
            x += ctx.measureText(item.l + ':').width + 2;
            ctx.fillStyle = col;
            ctx.fillText(item.v, x, y);
            x += ctx.measureText(item.v + ' ').width + 4;
        }

        // EMA legend
        if (this.ema9) {
            const ema9V = this.ema9[this.candles.length - 1];
            const ema21V = this.ema21 ? this.ema21[this.candles.length - 1] : 0;
            x += 6;
            ctx.fillStyle = this.opts.ema9Color;
            ctx.fillText('EMA9:' + ema9V.toFixed(prec), x, y);
            x += ctx.measureText('EMA9:' + ema9V.toFixed(prec) + '  ').width;
            if (this.ema21) {
                ctx.fillStyle = this.opts.ema21Color;
                ctx.fillText('EMA21:' + ema21V.toFixed(prec), x, y);
            }
        }
    }

    /* ── Events ── */
    _bindEvents() {
        const c = this.canvas;

        c.addEventListener('mousedown', (e) => {
            if (e.button !== 0) return;
            this._dragging = true;
            this._dragX0 = e.clientX;
            this._dragOff0 = this.scrollOff;
            c.style.cursor = 'grabbing';
        });

        window.addEventListener('mousemove', (e) => {
            const r = c.getBoundingClientRect();
            this._mouseX = e.clientX - r.left;
            this._mouseY = e.clientY - r.top;

            if (this._dragging) {
                this.scrollOff = Math.max(0, this._dragOff0 + (e.clientX - this._dragX0));
                this._dirty = true;
            } else {
                const chartW = this.width - this.rightMargin;
                const chartH = this.height - this.bottomMargin;
                this._showCross = this._mouseX >= 0 && this._mouseX <= chartW &&
                                   this._mouseY >= 0 && this._mouseY <= chartH;
                this._dirty = true;
            }
        });

        window.addEventListener('mouseup', () => {
            this._dragging = false;
            c.style.cursor = '';
        });

        c.addEventListener('mouseleave', () => {
            this._showCross = false;
            this._dirty = true;
        });

        c.addEventListener('wheel', (e) => {
            e.preventDefault();
            const delta = e.deltaY < 0 ? 1 : -1;
            const old = this.candleW;
            this.candleW = Math.max(2, Math.min(50, this.candleW + delta));
            if (this.candleW !== old) {
                // Keep zoom focused on mouse position
                const chartW = this.width - this.rightMargin;
                const mouseRatio = (this._mouseX >= 0 && this._mouseX < chartW)
                    ? this._mouseX / chartW : 0.5;
                const oldStep = old + this.gap;
                const newStep = this.candleW + this.gap;
                // Adjust scroll to keep the candle under the mouse in place
                const visibleCandles = chartW / oldStep;
                const candlesFromRight = (chartW - this._mouseX + this.scrollOff) / oldStep;
                this.scrollOff = Math.max(0, candlesFromRight * newStep - (chartW - this._mouseX));
                this._dirty = true;
            }
        }, { passive: false });

        // Touch support
        let _lastPinchDist = 0;
        c.addEventListener('touchstart', (e) => {
            if (e.touches.length === 1) {
                this._dragging = true;
                this._dragX0 = e.touches[0].clientX;
                this._dragOff0 = this.scrollOff;
            } else if (e.touches.length === 2) {
                _lastPinchDist = Math.hypot(
                    e.touches[0].clientX - e.touches[1].clientX,
                    e.touches[0].clientY - e.touches[1].clientY
                );
            }
        }, { passive: true });

        c.addEventListener('touchmove', (e) => {
            e.preventDefault();
            if (e.touches.length === 1 && this._dragging) {
                const dx = e.touches[0].clientX - this._dragX0;
                this.scrollOff = Math.max(0, this._dragOff0 + dx);
                this._dirty = true;
            } else if (e.touches.length === 2) {
                const dist = Math.hypot(
                    e.touches[0].clientX - e.touches[1].clientX,
                    e.touches[0].clientY - e.touches[1].clientY
                );
                if (_lastPinchDist > 0) {
                    const scale = dist / _lastPinchDist;
                    this.candleW = Math.max(2, Math.min(50, Math.round(this.candleW * scale)));
                    this._dirty = true;
                }
                _lastPinchDist = dist;
            }
        }, { passive: false });

        c.addEventListener('touchend', () => {
            this._dragging = false;
            _lastPinchDist = 0;
        }, { passive: true });
    }

    /* ── Helpers ── */
    _prec(p) {
        if (p >= 10000) return 1;
        if (p >= 1000) return 2;
        if (p >= 1) return 4;
        if (p >= 0.01) return 6;
        return 8;
    }

    _formatPrice(p) {
        const prec = this._prec(p);
        return p.toFixed(prec);
    }

    _fmtVol(v) {
        if (v >= 1e9) return (v / 1e9).toFixed(2) + 'B';
        if (v >= 1e6) return (v / 1e6).toFixed(2) + 'M';
        if (v >= 1e3) return (v / 1e3).toFixed(1) + 'K';
        return v.toFixed(0);
    }
}
