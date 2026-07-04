/* ============================================================
   CryptoScalp — High-Performance Canvas Chart Engine
   ============================================================
   Renders candlesticks + volume bars with 60fps interaction.
   Supports zooming (wheel) and panning (drag).
   Zero library dependencies.
   ============================================================ */

const DPR = Math.min(window.devicePixelRatio || 1, 2);

export class CustomChart {
    /**
     * @param {HTMLCanvasElement} canvas
     * @param {Object} [options]
     */
    constructor(canvas, options = {}) {
        this.canvas = canvas;
        this.ctx = canvas.getContext('2d', { alpha: false });
        this.options = {
            theme: 'dark',
            gridColor: '#1a1a24',
            textColor: '#66667a',
            upColor: '#00c853',
            downColor: '#ff1744',
            accentColor: '#ffb300',
            font: '10px JetBrains Mono, monospace',
            ...options
        };

        // ── Data ──
        this.candles = [];       // Array of { time, open, high, low, close, volume }
        this.symbol = '';
        this.timeframe = '5m';

        // ── Dimensions ──
        this.width = 0;
        this.height = 0;
        this.rightMargin = 60;   // px reserved for price scale
        this.bottomMargin = 24;  // px reserved for time scale
        this.volHeight = 60;     // px height reserved for volume bars

        // ── Scale & Pan ──
        this.candleWidth = 6;    // width of one candle in px
        this.candleSpacing = 2;  // spacing between candles in px
        this.scrollOffset = 0;   // horizontal scroll offset in px
        this.zoomFactor = 1.0;

        // ── Interactions ──
        this.isDragging = false;
        this.dragStartX = 0;
        this.dragStartOffset = 0;

        this.mouseX = -1;
        this.mouseY = -1;
        this.showCrosshair = false;

        this._setupEvents();
    }

    /**
     * Set active data and reset view.
     */
    setData(symbol, timeframe, candles) {
        this.symbol = symbol.toUpperCase();
        this.timeframe = timeframe;
        this.candles = candles || [];
        
        // Reset scroll: align to the right (latest candles)
        this.scrollOffset = 0;
        this.candleWidth = 6;
        
        this.resize();
    }

    /**
     * Update the very last candle (live ticks).
     */
    updateLastCandle(price, volume, isClosed) {
        if (this.candles.length === 0) return;
        
        const last = this.candles[this.candles.length - 1];
        
        last.close = price;
        if (price > last.high) last.high = price;
        if (price < last.low) last.low = price;
        last.volume += volume;

        this.draw();
    }

    /**
     * Append a new closed candle.
     */
    addCandle(candle) {
        // Prevent duplicate times
        if (this.candles.length > 0) {
            const last = this.candles[this.candles.length - 1];
            if (last.time === candle.time) {
                this.candles[this.candles.length - 1] = candle;
                this.draw();
                return;
            }
        }
        this.candles.push(candle);
        
        // Cap history depth
        if (this.candles.length > 1000) {
            this.candles.shift();
        }

        this.draw();
    }

    /**
     * Resize canvas to container.
     */
    resize() {
        const rect = this.canvas.getBoundingClientRect();
        this.width = rect.width;
        this.height = rect.height;

        this.canvas.width = this.width * DPR;
        this.canvas.height = this.height * DPR;
        this.ctx.setTransform(DPR, 0, 0, DPR, 0, 0);

        this.draw();
    }

    /**
     * Redraw the whole chart.
     */
    draw() {
        if (this.width === 0 || this.height === 0) return;

        const ctx = this.ctx;
        const totalCandleWidth = this.candleWidth + this.candleSpacing;

        // Clear canvas
        ctx.fillStyle = '#0b0b10'; // Match var(--bg-0)
        ctx.fillRect(0, 0, this.width, this.height);

        if (this.candles.length === 0) {
            ctx.fillStyle = this.options.textColor;
            ctx.font = this.options.font;
            ctx.textAlign = 'center';
            ctx.fillText('Загрузка истории...', this.width / 2, this.height / 2);
            return;
        }

        const chartWidth = this.width - this.rightMargin;
        const chartHeight = this.height - this.bottomMargin;

        // 1. Calculate visible range of candles
        // ScrollOffset is subtracted from the right side.
        // We start drawing from right to left.
        const rightmostX = chartWidth - this.scrollOffset;
        
        // Find visible indices
        let endIdx = this.candles.length - 1;
        let startIdx = 0;

        // Calculate how many candles fit
        const fitCount = Math.ceil(chartWidth / totalCandleWidth) + 2;
        const offsetCandles = Math.floor(this.scrollOffset / totalCandleWidth);
        
        endIdx = Math.max(0, this.candles.length - 1 - offsetCandles);
        startIdx = Math.max(0, endIdx - fitCount);

        // 2. Find min/max price and volume in visible range
        let minPrice = Infinity;
        let maxPrice = -Infinity;
        let maxVolume = 0;

        for (let i = startIdx; i <= endIdx; i++) {
            const c = this.candles[i];
            if (c.high > maxPrice) maxPrice = c.high;
            if (c.low < minPrice) minPrice = c.low;
            if (c.volume > maxVolume) maxVolume = c.volume;
        }

        if (minPrice === maxPrice) {
            minPrice -= 1;
            maxPrice += 1;
        }

        // Add 5% padding to top and bottom of price range
        const pricePadding = (maxPrice - minPrice) * 0.05 || 1;
        maxPrice += pricePadding;
        minPrice -= pricePadding;

        const priceRange = maxPrice - minPrice;

        // Helper: convert price to Y coordinate
        const getPriceY = (price) => {
            return chartHeight - ((price - minPrice) / priceRange) * chartHeight;
        };

        // Helper: convert Y coordinate to price (for crosshair)
        const getPriceFromY = (y) => {
            return maxPrice - (y / chartHeight) * priceRange;
        };

        // Helper: convert volume to Y coordinate
        const getVolY = (vol) => {
            if (maxVolume === 0) return chartHeight;
            return chartHeight - (vol / maxVolume) * this.volHeight;
        };

        // 3. Draw Grid Lines & Scales
        this._drawGrid(ctx, chartWidth, chartHeight, minPrice, maxPrice, getPriceY);

        // 4. Draw Candles and Volume Bars
        for (let i = startIdx; i <= endIdx; i++) {
            const c = this.candles[i];
            const candleNumFromRight = this.candles.length - 1 - i;
            const x = chartWidth - (candleNumFromRight * totalCandleWidth) - this.scrollOffset - this.candleWidth;

            // Skip off-screen drawing
            if (x + this.candleWidth < 0 || x > chartWidth) continue;

            const isGreen = c.close >= c.open;
            const candleColor = isGreen ? this.options.upColor : this.options.downColor;

            // Draw Volume Bar
            const volY = getVolY(c.volume);
            ctx.fillStyle = isGreen ? 'rgba(0, 200, 83, 0.15)' : 'rgba(255, 23, 68, 0.15)';
            ctx.fillRect(x, volY, this.candleWidth, chartHeight - volY);

            // Draw Wick (High to Low)
            ctx.strokeStyle = candleColor;
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(x + this.candleWidth / 2, getPriceY(c.high));
            ctx.lineTo(x + this.candleWidth / 2, getPriceY(c.low));
            ctx.stroke();

            // Draw Body
            const openY = getPriceY(c.open);
            const closeY = getPriceY(c.close);
            const bodyY = Math.min(openY, closeY);
            const bodyHeight = Math.max(1, Math.abs(openY - closeY));

            ctx.fillStyle = candleColor;
            ctx.fillRect(x, bodyY, this.candleWidth, bodyHeight);
        }

        // 5. Draw Crosshair & Hover Labels
        this._drawCrosshair(ctx, chartWidth, chartHeight, getPriceFromY);

        // 6. Draw HUD Overlay (OHLC of hovered or last candle)
        this._drawHUD(ctx, endIdx);
    }

    // ── Grid & Axes ──
    _drawGrid(ctx, w, h, minPrice, maxPrice, getPriceY) {
        ctx.strokeStyle = this.options.gridColor;
        ctx.lineWidth = 0.5;
        ctx.fillStyle = this.options.textColor;
        ctx.font = this.options.font;
        ctx.textAlign = 'left';

        // Horizontal Grid Lines & Price Labels
        const lineCount = 6;
        const step = (maxPrice - minPrice) / lineCount;
        for (let i = 0; i <= lineCount; i++) {
            const price = minPrice + i * step;
            const y = getPriceY(price);

            // Grid line
            ctx.beginPath();
            ctx.moveTo(0, y);
            ctx.lineTo(w, y);
            ctx.stroke();

            // Label
            ctx.fillText(price.toFixed(this._getPrecision(price)), w + 4, y + 3);
        }

        // Draw scale separator borders
        ctx.strokeStyle = '#16161f';
        ctx.beginPath();
        ctx.moveTo(w, 0);
        ctx.lineTo(w, h + this.bottomMargin);
        ctx.moveTo(0, h);
        ctx.lineTo(w + this.rightMargin, h);
        ctx.stroke();
    }

    // ── Crosshair ──
    _drawCrosshair(ctx, w, h, getPriceFromY) {
        if (!this.showCrosshair || this.mouseX < 0 || this.mouseX > w || this.mouseY < 0 || this.mouseY > h) return;

        ctx.strokeStyle = 'rgba(255, 255, 255, 0.15)';
        ctx.setLineDash([4, 4]);
        ctx.lineWidth = 1;

        // Vertical Line
        ctx.beginPath();
        ctx.moveTo(this.mouseX, 0);
        ctx.lineTo(this.mouseX, h);
        ctx.stroke();

        // Horizontal Line
        ctx.beginPath();
        ctx.moveTo(0, this.mouseY);
        ctx.lineTo(w, this.mouseY);
        ctx.stroke();

        ctx.setLineDash([]); // Reset

        // Price Label on Y Axis
        const hoveredPrice = getPriceFromY(this.mouseY);
        const priceLabel = hoveredPrice.toFixed(this._getPrecision(hoveredPrice));

        ctx.fillStyle = '#1c1c28';
        ctx.fillRect(w, this.mouseY - 8, this.rightMargin, 16);
        ctx.strokeStyle = this.options.accentColor;
        ctx.strokeRect(w, this.mouseY - 8, this.rightMargin, 16);

        ctx.fillStyle = '#fff';
        ctx.textAlign = 'left';
        ctx.fillText(priceLabel, w + 4, this.mouseY + 3);

        // Find hovered candle time
        const totalCandleWidth = this.candleWidth + this.candleSpacing;
        const candleNumFromRight = Math.floor((w - this.mouseX - this.scrollOffset) / totalCandleWidth);
        const hoverIdx = this.candles.length - 1 - candleNumFromRight;

        if (hoverIdx >= 0 && hoverIdx < this.candles.length) {
            const timeLabel = new Date(this.candles[hoverIdx].time).toLocaleTimeString('ru', { hour: '2-digit', minute: '2-digit' });
            const labelW = ctx.measureText(timeLabel).width + 8;
            const labelX = Math.max(0, Math.min(w - labelW, this.mouseX - labelW / 2));

            ctx.fillStyle = '#1c1c28';
            ctx.fillRect(labelX, h, labelW, this.bottomMargin);
            ctx.strokeStyle = this.options.accentColor;
            ctx.strokeRect(labelX, h, labelW, this.bottomMargin);

            ctx.fillStyle = '#fff';
            ctx.textAlign = 'center';
            ctx.fillText(timeLabel, labelX + labelW / 2, h + 15);
        }
    }

    // ── HUD Overlay ──
    _drawHUD(ctx, endIdx) {
        if (this.candles.length === 0) return;

        // Resolve which candle to show (hovered or last)
        let c = this.candles[this.candles.length - 1];

        if (this.showCrosshair) {
            const w = this.width - this.rightMargin;
            if (this.mouseX >= 0 && this.mouseX <= w) {
                const totalCandleWidth = this.candleWidth + this.candleSpacing;
                const candleNumFromRight = Math.floor((w - this.mouseX - this.scrollOffset) / totalCandleWidth);
                const hoverIdx = this.candles.length - 1 - candleNumFromRight;
                if (hoverIdx >= 0 && hoverIdx < this.candles.length) {
                    c = this.candles[hoverIdx];
                }
            }
        }

        const prec = this._getPrecision(c.close);

        // Render header string
        ctx.font = '10px JetBrains Mono, monospace';
        ctx.textAlign = 'left';
        
        ctx.fillStyle = this.options.textColor;
        ctx.fillText(this.symbol, 10, 16);

        let curX = 10 + ctx.measureText(this.symbol + '  ').width;

        const items = [
            { label: 'O', val: c.open.toFixed(prec) },
            { label: 'H', val: c.high.toFixed(prec) },
            { label: 'L', val: c.low.toFixed(prec) },
            { label: 'C', val: c.close.toFixed(prec) },
            { label: 'V', val: c.volume.toFixed(0) },
        ];

        const isUp = c.close >= c.open;
        const color = isUp ? this.options.upColor : this.options.downColor;

        for (const item of items) {
            ctx.fillStyle = this.options.textColor;
            ctx.fillText(item.label + ':', curX, 16);
            curX += ctx.measureText(item.label + ':').width + 2;

            ctx.fillStyle = color;
            ctx.fillText(item.val, curX, 16);
            curX += ctx.measureText(item.val + '  ').width;
        }
    }

    // ── Events ──
    _setupEvents() {
        this.canvas.addEventListener('mousedown', (e) => {
            if (e.button !== 0) return; // Left click only
            this.isDragging = true;
            this.dragStartX = e.clientX;
            this.dragStartOffset = this.scrollOffset;
        });

        window.addEventListener('mousemove', (e) => {
            const rect = this.canvas.getBoundingClientRect();
            this.mouseX = e.clientX - rect.left;
            this.mouseY = e.clientY - rect.top;

            if (this.isDragging) {
                const deltaX = e.clientX - this.dragStartX;
                // Move view left/right
                this.scrollOffset = Math.max(0, this.dragStartOffset + deltaX);
                this.draw();
            } else {
                const w = this.width - this.rightMargin;
                const h = this.height - this.bottomMargin;
                this.showCrosshair = this.mouseX >= 0 && this.mouseX <= w && this.mouseY >= 0 && this.mouseY <= h;
                this.draw();
            }
        });

        window.addEventListener('mouseup', () => {
            this.isDragging = false;
        });

        this.canvas.addEventListener('mouseleave', () => {
            this.showCrosshair = false;
            this.draw();
        });

        // Zoom via mouse wheel
        this.canvas.addEventListener('wheel', (e) => {
            e.preventDefault();
            const zoomAmount = e.deltaY < 0 ? 1 : -1;
            
            // Adjust candle width
            const oldWidth = this.candleWidth;
            this.candleWidth = Math.max(2, Math.min(40, this.candleWidth + zoomAmount));
            
            if (this.candleWidth !== oldWidth) {
                // Adjust scroll offset to keep zoom focused near center
                const totalCandleWidth = this.candleWidth + this.candleSpacing;
                const oldTotalWidth = oldWidth + this.candleSpacing;
                this.scrollOffset = (this.scrollOffset / oldTotalWidth) * totalCandleWidth;
                this.draw();
            }
        }, { passive: false });
    }

    _getPrecision(price) {
        if (price >= 1000) return 2;
        if (price >= 1) return 4;
        if (price >= 0.01) return 6;
        return 8;
    }
}
