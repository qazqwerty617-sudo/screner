/* ============================================================
   CryptoScalp — Virtual Scrolling Engine
   ============================================================
   Renders only visible rows + overscan buffer.
   Uses an Object Pool to recycle DOM elements.
   Fixed row height for O(1) offset calculations.
   ============================================================ */

import { CONFIG } from '../config.js';
import { emit, Events } from '../core/event-bus.js';

export class VirtualScroll {
    /**
     * @param {Object} options
     * @param {HTMLElement} options.container — scrollable wrapper
     * @param {HTMLElement} options.tbody — <tbody> element
     * @param {number} options.rowHeight — fixed row height in px
     * @param {number} options.overscan — extra rows above/below viewport
     * @param {Function} options.renderRow — (index, rowEl) => void
     * @param {Function} options.createRow — () => HTMLElement
     */
    constructor(options) {
        this.container = options.container;
        this.tbody = options.tbody;
        this.rowHeight = options.rowHeight || CONFIG.rowHeight;
        this.overscan = options.overscan || CONFIG.overscanRows;
        this.renderRow = options.renderRow;
        this.createRow = options.createRow;

        // State
        this.totalItems = 0;
        this._visibleIndices = null;  // Uint32Array of data indices to display
        this._startIdx = 0;
        this._endIdx = 0;
        this._scrollTop = 0;

        // Object Pool — reuse DOM rows
        this._pool = [];
        this._activeRows = new Map(); // visibleIdx → rowEl
        this._poolSize = 0;

        // Spacers for scroll height
        this._topSpacer = document.createElement('tr');
        this._bottomSpacer = document.createElement('tr');
        this._topSpacer.className = 'vs-spacer vs-spacer--top';
        this._bottomSpacer.className = 'vs-spacer vs-spacer--bottom';

        const topTd = document.createElement('td');
        topTd.setAttribute('colspan', '100');
        topTd.style.cssText = 'padding:0;border:none;height:0';
        this._topSpacer.appendChild(topTd);

        const bottomTd = document.createElement('td');
        bottomTd.setAttribute('colspan', '100');
        bottomTd.style.cssText = 'padding:0;border:none;height:0';
        this._bottomSpacer.appendChild(bottomTd);

        // Bind scroll handler with rAF throttle
        this._rafId = 0;
        this._pendingScroll = false;
        this._onScroll = this._handleScroll.bind(this);
        this.container.addEventListener('scroll', this._onScroll, { passive: true });
    }

    /**
     * Set the data indices to display.
     * @param {Uint32Array|Array} indices — sorted data store indices
     */
    setData(indices) {
        this._visibleIndices = indices instanceof Uint32Array ? indices : new Uint32Array(indices);
        this.totalItems = this._visibleIndices.length;
        this._recalculate();
    }

    /**
     * Force full re-render (e.g. after sort/filter).
     */
    refresh() {
        this._recalculate();
    }

    /**
     * Update only specific rows that changed (for delta updates).
     * @param {Set|Array} changedDataIndices — data store indices that changed
     */
    updateChanged(changedDataIndices) {
        const changedSet = changedDataIndices instanceof Set
            ? changedDataIndices
            : new Set(changedDataIndices);

        for (const [visIdx, rowEl] of this._activeRows) {
            const dataIdx = this._visibleIndices[visIdx];
            if (changedSet.has(dataIdx)) {
                this.renderRow(dataIdx, rowEl, visIdx);
            }
        }
    }

    /**
     * Get the currently visible data indices range.
     */
    getVisibleRange() {
        return {
            start: this._startIdx,
            end: this._endIdx,
            total: this.totalItems,
        };
    }

    /**
     * Destroy and clean up.
     */
    destroy() {
        this.container.removeEventListener('scroll', this._onScroll);
        if (this._rafId) cancelAnimationFrame(this._rafId);
        this._pool = [];
        this._activeRows.clear();
        this.tbody.innerHTML = '';
    }

    // ── Private ──

    _handleScroll() {
        if (this._pendingScroll) return;
        this._pendingScroll = true;

        this._rafId = requestAnimationFrame(() => {
            this._pendingScroll = false;
            this._scrollTop = this.container.scrollTop;
            this._recalculate();

            emit(Events.SCROLL_CHANGED, {
                scrollTop: this._scrollTop,
                start: this._startIdx,
                end: this._endIdx,
            });
        });
    }

    _recalculate() {
        if (!this._visibleIndices || this.totalItems === 0) {
            this._clearAll();
            return;
        }

        const scrollTop = this.container.scrollTop;
        const viewportHeight = this.container.clientHeight;

        // Calculate visible range
        const rawStart = Math.floor(scrollTop / this.rowHeight);
        const rawEnd = Math.ceil((scrollTop + viewportHeight) / this.rowHeight);

        const start = Math.max(0, rawStart - this.overscan);
        const end = Math.min(this.totalItems, rawEnd + this.overscan);

        // Skip if range hasn't changed
        if (start === this._startIdx && end === this._endIdx) return;

        this._startIdx = start;
        this._endIdx = end;

        this._render(start, end);
    }

    _render(start, end) {
        // 1. Return rows outside range to pool
        for (const [visIdx, rowEl] of this._activeRows) {
            if (visIdx < start || visIdx >= end) {
                this._returnToPool(rowEl);
                this._activeRows.delete(visIdx);
            }
        }

        // 2. Create/reuse rows for visible range
        const fragment = document.createDocumentFragment();
        const rowsToInsert = [];

        for (let i = start; i < end; i++) {
            if (this._activeRows.has(i)) continue;

            const rowEl = this._getFromPool();
            const dataIdx = this._visibleIndices[i];

            this.renderRow(dataIdx, rowEl, i);
            this._activeRows.set(i, rowEl);
            rowsToInsert.push({ visIdx: i, el: rowEl });
        }

        // 3. Rebuild tbody with spacers
        // Calculate spacer heights
        const topHeight = start * this.rowHeight;
        const bottomHeight = (this.totalItems - end) * this.rowHeight;

        this._topSpacer.firstChild.style.height = `${topHeight}px`;
        this._bottomSpacer.firstChild.style.height = `${bottomHeight}px`;

        // Batch DOM update
        this.tbody.innerHTML = '';
        this.tbody.appendChild(this._topSpacer);

        // Sort active rows by visual index
        const sorted = [...this._activeRows.entries()].sort((a, b) => a[0] - b[0]);
        for (const [, rowEl] of sorted) {
            this.tbody.appendChild(rowEl);
        }

        this.tbody.appendChild(this._bottomSpacer);
    }

    _clearAll() {
        for (const [, rowEl] of this._activeRows) {
            this._returnToPool(rowEl);
        }
        this._activeRows.clear();
        this.tbody.innerHTML = '';
        this._startIdx = 0;
        this._endIdx = 0;
    }

    // ── Object Pool ──

    _getFromPool() {
        if (this._pool.length > 0) {
            return this._pool.pop();
        }
        // Create new row
        this._poolSize++;
        return this.createRow();
    }

    _returnToPool(rowEl) {
        // Don't let pool grow unbounded
        if (this._pool.length < 100) {
            this._pool.push(rowEl);
        }
    }
}

export default VirtualScroll;
