/* ============================================================
   CryptoScalp — Main Application (Real-time futures screener)
   ============================================================
   Pipeline (lowest-latency path available per exchange):

   Binance Futures  → ONE combined WS socket:
                      !ticker@arr (24h) + !markPrice@arr@1s
                      (funding/mark/nextFunding) + !forceOrder@arr (liq)
                      OI & L/S ratio have NO all-market WS → REST polled.
   Binance Spot     → !ticker@arr (real-time).
   Bybit Linear     → REST snapshot every ~3s (one call returns ALL
                      tickers + fundingRate + openInterest + markPrice).
   OKX              → REST snapshot every ~4s.

   WS → rAF-batched flush → parse → DataStore.patch →
   throttled filter/sort → VirtualScroll → DOM

   No mocked data anywhere: missing source → "—".
   ============================================================ */

import { CONFIG } from './config.js';
import * as state from './state.js';
import { on, emit, Events } from './core/event-bus.js';
import { DataStore } from './core/data-store.js';
import { WSManager } from './core/ws-manager.js';
import { VirtualScroll } from './engine/virtual-scroll.js';
import { formatPrice, formatPercent, formatVolume, formatInt } from './utils/format.js';
import { CustomChart } from './engine/custom-chart.js';
import perf from './utils/perf.js';
import toast from './ui/toast.js';

// ── Proxy helper: все REST запросы идут через сервер, обходя CORS и rate limits ──
function _proxyFetch(url) {
    return fetch(`/api/proxy?url=${encodeURIComponent(url)}`);
}

// ── Globals ──
const store = new DataStore();
const wsManager = new WSManager();
let virtualScroll = null;
let currentIndices = new Uint32Array(0);
let chartInstance = null;
let activeSymbol = '';
let activeKlineStream = null;

// Polling timers (kept here so we can clear on exchange/market switch)
const _timers = {
    bybitTickers: null,
    okxTickers: null,
    binanceOi: null,
    binanceLs: null,
    liqGc: null,
    status: null,
};

// Throttle: never re-filter/sort/render from WS more often than this.
const RENDER_THROTTLE_MS = 250;
let _renderScheduled = false;
let _renderTimer = null;

// Alerts ticker items
const _alertItems = [];

// Chart auto-load guard
let _initialChartLoaded = false;

// ============================================================
//  INIT
// ============================================================
function init() {
    console.log('[CryptoScalp] init (real-time futures mode)...');

    toast.init();
    _initClock();
    _initExchangeTabs();
    _initPills();
    _initFilters();
    _initSearch();
    _initTableSort();
    _initTableControls();
    _initVirtualScroll();
    _initCustomChart();
    _initAlertsTicker();

    on(Events.WS_MESSAGE, _handleWSMessages);
    on(Events.WS_CONNECTED, () => {
        _setConnected(true);
        toast.success(`Подключено: ${state.get('exchange').toUpperCase()}`);
        // Re-subscribe kline stream after reconnect
        if (activeSymbol) {
            const [ex, sym] = activeSymbol.split(':');
            _switchKlineStream(ex.toLowerCase(), sym, state.get('timeframe'));
        }
    });
    on(Events.WS_DISCONNECTED, () => _setConnected(false));

    perf.start();

    // Periodic status-bar + latency refresh
    _timers.status = setInterval(_updateStatusBar, 1000);
    // Periodic liquidation GC (drop expired events, recompute windows)
    _timers.liqGc = setInterval(() => store.gcLiquidations(), CONFIG.poll.liqGcMs);

    _connectExchange(state.get('exchange'));
    _showEmpty(true);
    _updateStatusBar();

    console.log('[CryptoScalp] Ready.');
}

// ============================================================
//  CLOCK
// ============================================================
function _initClock() {
    const el = document.getElementById('clock');
    const tick = () => {
        const now = new Date();
        el.textContent = `${String(now.getHours()).padStart(2,'0')}:${String(now.getMinutes()).padStart(2,'0')}:${String(now.getSeconds()).padStart(2,'0')}`;
    };
    tick();
    setInterval(tick, 1000);
}

// ============================================================
//  EXCHANGE TABS
// ============================================================
function _initExchangeTabs() {
    const container = document.getElementById('exchange-tabs');
    if (!container) return;
    container.querySelectorAll('.topbar__ex-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            container.querySelectorAll('.topbar__ex-btn').forEach(b => b.classList.remove('topbar__ex-btn--active'));
            btn.classList.add('topbar__ex-btn--active');

            const newExchange = btn.dataset.exchange;
            state.set('exchange', newExchange);
            _resetData();
            _showEmpty(true);
            _connectExchange(newExchange);
            _updateStatusBar();
            _loadChart(newExchange, 'BTCUSDT');
        });
    });
}

function _resetData() {
    store.clear();
    currentIndices = new Uint32Array(0);
    activeKlineStream = null;
    _initialChartLoaded = false;
    _clearPolling();
}

function _clearPolling() {
    for (const k of ['bybitTickers','okxTickers','binanceOi','binanceLs']) {
        clearInterval(_timers[k]);
        _timers[k] = null;
    }
}

// ============================================================
//  PILLS (market type, quote, tf)
// ============================================================
function _initPills() {
    const groups = {
        'market-type-pills': 'marketType',
        'quote-pills': 'quote',
        'tf-pills': 'timeframe',
    };

    for (const [containerId, stateKey] of Object.entries(groups)) {
        const container = document.getElementById(containerId);
        if (!container) continue;
        container.querySelectorAll('.topbar__pill').forEach(pill => {
            pill.addEventListener('click', () => {
                container.querySelectorAll('.topbar__pill').forEach(p => p.classList.remove('topbar__pill--active'));
                pill.classList.add('topbar__pill--active');

                const val = pill.dataset.value;
                state.set(stateKey, val);

                if (stateKey === 'marketType') {
                    _resetData();
                    _showEmpty(true);
                    const activeEx = state.get('exchange');
                    _connectExchange(activeEx);
                    _loadChart(activeEx, 'BTCUSDT');
                } else {
                    _runFilterSortImmediate();
                }

                if (stateKey === 'timeframe') _updateChartInterval(val);
            });
        });
    }
}

// ============================================================
//  FILTERS
// ============================================================
function _initFilters() {
    document.getElementById('btn-apply')?.addEventListener('click', () => {
        _collectFilters();
        _runFilterSortImmediate();
        toast.info('Фильтры применены');
    });

    document.getElementById('btn-reset')?.addEventListener('click', () => {
        ['f-vol-min','f-chg-min','f-chg-max','f-funding-min','f-funding-max','f-oi-min','f-liq-min','f-ls-min','f-ls-max'].forEach(id => {
            const el = document.getElementById(id);
            if (el) el.value = '';
        });
        state.set('filters', {
            volumeMin:null, changeMin:null, changeMax:null, tradesMin:null,
            fundingMin:null, fundingMax:null, oiMin:null, liqMin:null, lsMin:null, lsMax:null,
        });
        state.set({ page: 1, searchQuery: '' });
        const si = document.getElementById('search-input');
        if (si) si.value = '';
        _runFilterSortImmediate();
    });
}

function _collectFilters() {
    state.set('filters', {
        volumeMin: _parseNum('f-vol-min'),
        changeMin: _parseNum('f-chg-min'),
        changeMax: _parseNum('f-chg-max'),
        fundingMin: _parseNum('f-funding-min'),
        fundingMax: _parseNum('f-funding-max'),
        oiMin:     _parseNum('f-oi-min'),
        liqMin:    _parseNum('f-liq-min'),
        lsMin:     _parseNum('f-ls-min'),
        lsMax:     _parseNum('f-ls-max'),
    });
    state.set('page', 1);
}

function _parseNum(id) {
    const el = document.getElementById(id);
    if (!el || !el.value) return null;
    let v = el.value.replace(/[^0-9.\-kKmMbB]/g, '');
    let n = parseFloat(v);
    if (isNaN(n)) return null;
    const suffix = v.slice(-1).toUpperCase();
    if (suffix === 'K') n *= 1e3;
    else if (suffix === 'M') n *= 1e6;
    else if (suffix === 'B') n *= 1e9;
    return n;
}

// ============================================================
//  SEARCH
// ============================================================
function _initSearch() {
    const input = document.getElementById('search-input');
    if (!input) return;
    let t;
    input.addEventListener('input', (e) => {
        clearTimeout(t);
        t = setTimeout(() => {
            state.set('searchQuery', e.target.value.trim().toUpperCase());
            state.set('page', 1);
            _runFilterSortImmediate();
        }, 120);
    });
}

// ============================================================
//  TABLE SORT
// ============================================================
function _initTableSort() {
    document.querySelectorAll('.t__h[data-sort]').forEach(th => {
        th.addEventListener('click', () => {
            const field = th.dataset.sort;
            const s = state.raw();
            if (s.sortBy === field) {
                state.set('sortDir', s.sortDir === 'asc' ? 'desc' : 'asc');
            } else {
                state.set({ sortBy: field, sortDir: 'desc' });
            }
            document.querySelectorAll('.t__h[data-sort]').forEach(h => {
                h.classList.remove('t__h--sorted-asc', 't__h--sorted-desc');
            });
            th.classList.add(`t__h--sorted-${state.get('sortDir')}`);
            _runFilterSortImmediate();
        });
    });
}

// ============================================================
//  TABLE CONTROLS
// ============================================================
function _initTableControls() {
    const toggle = document.getElementById('filters-toggle');
    const content = document.getElementById('filters-content');
    const arrow = toggle?.querySelector('.section-header__arrow');

    content?.classList.add('filters-content--collapsed');
    arrow?.classList.add('section-header__arrow--rotated');

    toggle?.addEventListener('click', () => {
        content?.classList.toggle('filters-content--collapsed');
        arrow?.classList.toggle('section-header__arrow--rotated');
    });

    document.getElementById('btn-refresh')?.addEventListener('click', () => {
        _resetData();
        _connectExchange(state.get('exchange'));
        toast.info('Переподключение...');
    });

    document.getElementById('btn-export')?.addEventListener('click', _exportCSV);
}

// ============================================================
//  CUSTOM CANVAS CHART
// ============================================================
function _initCustomChart() {
    const canvas = document.getElementById('main-chart');
    if (!canvas) return;
    chartInstance = new CustomChart(canvas);
    window.addEventListener('resize', () => chartInstance.resize());
    chartInstance.resize();
    console.log('[CryptoScalp] Custom Chart initialized');
}

async function _loadChart(exchange, symbol) {
    const s = state.raw();
    const cleanSym = symbol.toUpperCase().replace('-', '').replace('/', '');
    const formattedSymbol = `${exchange.toUpperCase()}:${cleanSym}`;

    if (activeSymbol === formattedSymbol && chartInstance && chartInstance.candles.length > 0) return;
    activeSymbol = formattedSymbol;
    console.log(`[CryptoScalp] Switching chart to: ${formattedSymbol}`);

    if (chartInstance) chartInstance.setData(cleanSym, s.timeframe, []);
    _switchKlineStream(exchange, cleanSym, s.timeframe);

    try {
        const candles = await _fetchKlineHistory(exchange, cleanSym, s.timeframe);
        if (chartInstance && activeSymbol === formattedSymbol) {
            chartInstance.setData(cleanSym, s.timeframe, candles);
        }
    } catch (err) {
        console.error('[CryptoScalp] History load error:', err);
        toast.error(`Ошибка загрузки истории ${cleanSym}`);
    }
}

function _updateChartInterval(timeframe) {
    if (!activeSymbol) return;
    const parts = activeSymbol.split(':');
    _loadChart(parts[0].toLowerCase(), parts[1]);
}

async function _fetchKlineHistory(exchange, symbol, timeframe) {
    const limit = CONFIG.chart.historyLimit;
    const marketType = state.get('marketType') || 'spot';

    if (exchange === 'binance') {
        const base = marketType === 'futures' ? CONFIG.exchanges.binance.restFutures : CONFIG.exchanges.binance.restSpot;
        const path = marketType === 'futures' ? '/fapi/v1/klines' : '/api/v3/klines';
        const res = await _proxyFetch(`${base}${path}?symbol=${symbol}&interval=${timeframe}&limit=${limit}`);
        const data = await res.json();
        return data.map(item => ({
            time: item[0], open: +item[1], high: +item[2], low: +item[3],
            close: +item[4], volume: +item[5]
        }));
    }
    if (exchange === 'bybit') {
        const bybitInterval = timeframe.endsWith('m') ? timeframe.replace('m','') : String(parseInt(timeframe) * 60);
        const category = marketType === 'futures' ? 'linear' : 'spot';
        const res = await _proxyFetch(`https://api.bybit.com/v5/market/kline?category=${category}&symbol=${symbol}&interval=${bybitInterval}&limit=${limit}`);
        const list = (await res.json()).result?.list || [];
        return list.reverse().map(item => ({
            time: +item[0], open: +item[1], high: +item[2], low: +item[3],
            close: +item[4], volume: +item[5]
        }));
    }
    if (exchange === 'okx') {
        const okxInterval = timeframe.endsWith('h') ? timeframe.replace('h','H') : timeframe;
        const okxSymbol = _okxInstId(symbol, marketType);
        const res = await _proxyFetch(`https://www.okx.com/api/v5/market/candles?instId=${okxSymbol}&bar=${okxInterval}&limit=${limit}`);
        const list = (await res.json()).data || [];
        return list.reverse().map(item => ({
            time: +item[0], open: +item[1], high: +item[2], low: +item[3],
            close: +item[4], volume: +item[5]
        }));
    }
    return [];
}

function _switchKlineStream(exchange, symbol, timeframe) {
    if (activeKlineStream) {
        wsManager.unsubscribe([activeKlineStream]);
        activeKlineStream = null;
    }
    const marketType = state.get('marketType') || 'spot';
    const symLower = symbol.toLowerCase();
    let newStream = null;

    if (exchange === 'binance') {
        // Binance futures ticker socket is the combined market socket; klines need their own WS.
        const wsBase = marketType === 'futures' ? CONFIG.exchanges.binance.wsFuturesKline : CONFIG.exchanges.binance.wsSpotKline;
        // Subscribe via the same manager (it targets the connected URL; for klines we send a SUBSCRIBE).
        newStream = `${symLower}@kline_${timeframe}`;
        wsManager.subscribe([newStream]);
    } else if (exchange === 'bybit') {
        const bybitInterval = timeframe.endsWith('m') ? timeframe.replace('m','') : String(parseInt(timeframe) * 60);
        newStream = `kline.${bybitInterval}.${symbol}`;
        wsManager.subscribe([newStream]);
    } else if (exchange === 'okx') {
        const okxInterval = timeframe.endsWith('h') ? timeframe.replace('h','H') : timeframe;
        newStream = { channel: `candle${okxInterval}`, instId: _okxInstId(symbol, marketType) };
        wsManager.subscribe([newStream]);
    }

    if (newStream) {
        activeKlineStream = newStream;
        console.log(`[WS] Subscribed to kline stream:`, newStream);
    }
}

// ============================================================
//  VIRTUAL SCROLL + ROW RENDER
// ============================================================
function _initVirtualScroll() {
    const container = document.getElementById('table-wrapper');
    const tbody = document.getElementById('screener-tbody');
    virtualScroll = new VirtualScroll({
        container, tbody,
        rowHeight: 30, overscan: 10,
        createRow: _createRow,
        renderRow: _renderRow,
    });
}

// Columns: 0 star | 1 pair | 2 price | 3 change | 4 volume | 5 OI | 6 funding | 7 liq | 8 L/S
function _createRow() {
    const tr = document.createElement('tr');

    const td0 = document.createElement('td');
    td0.className = 'td-star';
    const starBtn = document.createElement('button');
    starBtn.className = 'star-btn';
    starBtn.textContent = '☆';
    starBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const sym = tr.dataset.sym;
        if (sym) {
            state.toggleWatchlist(sym);
            const isOn = state.raw().watchlist.has(sym);
            starBtn.textContent = isOn ? '★' : '☆';
            starBtn.classList.toggle('star-btn--on', isOn);
        }
    });
    td0.appendChild(starBtn);
    tr.appendChild(td0);

    _addTd(tr, 'td-pair');
    _addTd(tr, 'td-num td-price');
    _addTd(tr, 'td-chg');
    _addTd(tr, 'td-num td-vol');
    _addTd(tr, 'td-num td-oi');
    _addTd(tr, 'td-num td-funding');
    _addTd(tr, 'td-num td-liq');
    _addTd(tr, 'td-num td-ls');

    tr.addEventListener('click', () => {
        const sym = tr.dataset.sym;
        if (sym) _loadChart(state.get('exchange'), sym);
    });

    return tr;
}

function _addTd(tr, cls) {
    const td = document.createElement('td');
    td.className = cls;
    tr.appendChild(td);
}

function _renderRow(dataIdx, tr) {
    const row = store.getRow(dataIdx);
    tr.dataset.sym = row.symbol;
    const cells = tr.children;

    // 0: star
    const starBtn = cells[0]?.querySelector('.star-btn');
    if (starBtn) {
        const isOn = state.raw().watchlist.has(row.symbol);
        starBtn.textContent = isOn ? '★' : '☆';
        starBtn.classList.toggle('star-btn--on', isOn);
    }

    // 1: pair
    cells[1].innerHTML = `<span class="td-pair__base">${row.base}</span><span class="td-pair__quote">/${row.quote}</span>`;

    // 2: price
    cells[2].textContent = row.price > 0 ? formatPrice(row.price) : '—';
    cells[2].className = 'td-num td-price ' + _priceFlashClass(row.price, row.prevPrice);

    // 3: change %
    cells[3].textContent = formatPercent(row.change);
    cells[3].className = 'td-chg ' + _heatmapClass(row.change);

    // 4: volume
    cells[4].textContent = row.volume > 0 ? formatVolume(row.volume) : '—';

    // 5: Open Interest (USD)
    cells[5].textContent = row.openInterestUsd > 0 ? formatVolume(row.openInterestUsd) : '—';

    // 6: funding (spot → dash; futures with no data → dash, no mocks)
    if (state.get('marketType') === 'spot') {
        cells[6].textContent = '—';
        cells[6].className = 'td-num td-funding td-funding--spot';
    } else if (row.funding || row.funding === 0 ? row.funding !== 0 : false) {
        cells[6].textContent = _formatFunding(row.funding, row.nextFundingTime);
        cells[6].className = 'td-num td-funding ' + _fundingClass(row.funding);
    } else {
        cells[6].textContent = '—';
        cells[6].className = 'td-num td-funding';
    }

    // 7: liquidations (5m window)
    const liqL = row.liqLongUsd, liqS = row.liqShortUsd;
    if (liqL > 0 || liqS > 0) {
        cells[7].innerHTML = `<span class="liq-l">${liqL > 0 ? formatVolume(liqL) : '·'}</span><span class="liq-sep">/</span><span class="liq-s">${liqS > 0 ? formatVolume(liqS) : '·'}</span>`;
        cells[7].className = 'td-num td-liq' + (liqS > liqL ? ' td-liq--short' : ' td-liq--long');
    } else {
        cells[7].textContent = '—';
        cells[7].className = 'td-num td-liq';
    }

    // 8: L/S ratio
    cells[8].textContent = row.longShortRatio > 0 ? row.longShortRatio.toFixed(2) : '—';
    cells[8].className = 'td-num td-ls' + (row.longShortRatio > 0 ? _lsClass(row.longShortRatio) : '');
}

function _formatFunding(rate, nextFundingTime) {
    const pct = rate * 100;
    const sign = pct >= 0 ? '+' : '';
    let cd = '';
    if (nextFundingTime > 0) {
        const diff = nextFundingTime - Date.now();
        if (diff > 0) {
            const h = Math.floor(diff / 3600000);
            const m = Math.floor((diff % 3600000) / 60000);
            cd = `${h}h${String(m).padStart(2,'0')}`;
        }
    }
    return `${sign}${pct.toFixed(4)}%${cd ? ' ' + cd : ''}`;
}

function _fundingClass(rate) {
    const pct = rate * 100;
    if (pct > 0.05) return 'td-funding--high';
    if (pct < 0) return 'td-funding--negative';
    return 'td-funding--neutral';
}

function _lsClass(ls) {
    if (ls >= 2.0) return ' td-ls--long';      // crowd long
    if (ls <= 0.8) return ' td-ls--short';     // crowd short
    return '';
}

function _priceFlashClass(price, prevPrice) {
    if (!prevPrice || prevPrice === price) return '';
    return price > prevPrice ? 'td-price--up' : 'td-price--down';
}

function _heatmapClass(change) {
    if (change === 0 || isNaN(change)) return 'td-chg--zero';
    const abs = Math.abs(change);
    if (change > 0) {
        if (abs >= 5) return 'td-chg--p3';
        if (abs >= 2) return 'td-chg--p2';
        return 'td-chg--p1';
    } else {
        if (abs >= 5) return 'td-chg--n3';
        if (abs >= 2) return 'td-chg--n2';
        return 'td-chg--n1';
    }
}

// ============================================================
//  CONNECTION & DATA SOURCES
// ============================================================
function _connectExchange(exchange) {
    const exConfig = CONFIG.exchanges[exchange];
    if (!exConfig) { toast.error(`Биржа "${exchange}" не найдена`); return; }

    const marketType = state.get('marketType') || 'spot';

    // ── WebSocket (used for Binance real-time + klines for chart on all) ──
    let url = null;
    if (exchange === 'binance') {
        url = marketType === 'futures' ? exConfig.wsFutures : exConfig.wsSpot;
    } else if (exchange === 'bybit') {
        url = marketType === 'futures' ? exConfig.wsBase : exConfig.wsSpot;
    } else if (exchange === 'okx') {
        url = exConfig.wsBase;
    }
    if (url) wsManager.connect(exchange, url);

    // ── Initial REST snapshot + set up polling ──
    _fetchInitialTickers(exchange);
    _setupPolling(exchange);
}

function _setupPolling(exchange) {
    _clearPolling();
    if (exchange === 'bybit') {
        _timers.bybitTickers = setInterval(() => _fetchInitialTickers('bybit'), CONFIG.poll.bybitTickersMs);
    } else if (exchange === 'okx') {
        _timers.okxTickers = setInterval(() => _fetchInitialTickers('okx'), CONFIG.poll.okxTickersMs);
    } else if (exchange === 'binance') {
        // OI + L/S ratio have no all-market stream → poll top-N by volume.
        _timers.binanceOi = setInterval(_pollBinanceOpenInterest, CONFIG.poll.binanceOpenInterestMs);
        _timers.binanceLs = setInterval(_pollBinanceLsRatio, CONFIG.poll.binanceLsRatioMs);
    }
}

async function _fetchInitialTickers(exchange) {
    const s = state.raw();
    const marketType = s.marketType || 'spot';
    let url = '';

    if (exchange === 'binance') {
        url = marketType === 'futures'
            ? `${CONFIG.exchanges.binance.restFutures}/fapi/v1/ticker/24hr`
            : `${CONFIG.exchanges.binance.restSpot}/api/v3/ticker/24hr`;
    } else if (exchange === 'bybit') {
        const cat = marketType === 'futures' ? 'linear' : 'spot';
        url = `https://api.bybit.com/v5/market/tickers?category=${cat}`;
    } else if (exchange === 'okx') {
        const instType = marketType === 'futures' ? 'SWAP' : 'SPOT';
        url = `https://www.okx.com/api/v5/market/tickers?instType=${instType}`;
    }

    try {
        const res = await _proxyFetch(url);
        const json = await res.json();
        let rawTickers = [];
        if (exchange === 'binance') rawTickers = Array.isArray(json) ? json : [];
        else if (exchange === 'bybit') rawTickers = json.result?.list || [];
        else if (exchange === 'okx') rawTickers = json.data || [];

        const tickers = rawTickers.map(t => _parseRestTicker(exchange, t, marketType)).filter(Boolean);
        if (tickers.length > 0) {
            store.batchUpsert(exchange, tickers);
            _scheduleRender();
            _showEmpty(false);
        }

        // Binance futures: also seed funding/mark/nextFunding from premiumIndex (one call, all symbols)
        if (exchange === 'binance' && marketType === 'futures') {
            _fetchBinancePremiumIndex();
        }
    } catch (err) {
        console.error(`[REST] Error fetching tickers for ${exchange}:`, err);
    }
}

async function _fetchBinancePremiumIndex() {
    try {
        const res = await _proxyFetch(`${CONFIG.exchanges.binance.restFutures}/fapi/v1/premiumIndex`);
        const arr = await res.json();
        if (!Array.isArray(arr)) return;
        const patch = [];
        for (const p of arr) {
            const idx = store.getIndex('binance', p.symbol);
            if (idx < 0) continue;
            // apply via patch by symbol object
            patch.push({
                symbol: p.symbol, base: p.symbol.replace(/USDT$/, ''), quote: 'USDT',
                funding: parseFloat(p.lastFundingRate) || 0,
                nextFundingTime: parseInt(p.nextFundingTime) || 0,
                markPrice: parseFloat(p.markPrice) || 0,
            });
        }
        if (patch.length) store.batchUpsert('binance', patch);
        _scheduleRender();
    } catch (err) {
        console.error('[REST] premiumIndex error:', err);
    }
}

async function _pollBinanceOpenInterest() {
    if (state.get('exchange') !== 'binance' || state.get('marketType') !== 'futures') return;
    // Pick top-N by volume that we currently hold.
    const top = _topSymbolsByVolume(CONFIG.poll.topN);
    if (top.length === 0) return;

    // Binance openInterest is per-symbol; batch with Promise.all (respecting weight limits).
    const base = CONFIG.exchanges.binance.restFutures;
    const results = await Promise.all(top.map(sym =>
        _proxyFetch(`${base}/fapi/v1/openInterest?symbol=${sym}`)
            .then(r => r.json())
            .then(j => ({ sym, oi: parseFloat(j.openInterest) || 0 }))
            .catch(() => ({ sym, oi: 0 }))
    ));
    for (const { sym, oi } of results) {
        const idx = store.getIndex('binance', sym);
        if (idx >= 0) store.patch(idx, { openInterest: oi });
    }
    _scheduleRender();
}

async function _pollBinanceLsRatio() {
    if (state.get('exchange') !== 'binance' || state.get('marketType') !== 'futures') return;
    const top = _topSymbolsByVolume(Math.min(CONFIG.poll.topN, 30));
    if (top.length === 0) return;
    const base = 'https://fapi.binance.com';
    const results = await Promise.all(top.map(sym =>
        _proxyFetch(`${base}/futures/data/globalLongShortAccountRatio?symbol=${sym}&period=5m&limit=1`)
            .then(r => r.json())
            .then(j => {
                const rec = Array.isArray(j) ? j[0] : null;
                return rec ? { sym, ls: parseFloat(rec.longShortRatio) || 0 } : { sym, ls: 0 };
            })
            .catch(() => ({ sym, ls: 0 }))
    ));
    for (const { sym, ls } of results) {
        const idx = store.getIndex('binance', sym);
        if (idx >= 0) store.patch(idx, { longShortRatio: ls });
    }
    _scheduleRender();
}

function _topSymbolsByVolume(n) {
    const list = [];
    for (let i = 0; i < store.count; i++) {
        if (store.getExchange(i) !== 'binance') continue;
        list.push({ sym: store.getSymbol(i), vol: store.getVolume(i) });
    }
    list.sort((a, b) => b.vol - a.vol);
    return list.slice(0, n).map(x => x.sym);
}

// ============================================================
//  TICKER PARSERS (REST + WS) — no mocked fields
// ============================================================
function _parseRestTicker(exchange, t, marketType) {
    if (exchange === 'binance') {
        const symbol = t.symbol;
        if (marketType === 'futures') {
            if (!symbol.endsWith('USDT')) return null;
            return {
                symbol, base: symbol.replace(/USDT$/, ''), quote: 'USDT',
                price: parseFloat(t.lastPrice) || 0,
                change: parseFloat(t.priceChangePercent) || 0,
                volume: parseFloat(t.quoteVolume) || 0,
                high: parseFloat(t.highPrice) || 0,
                low: parseFloat(t.lowPrice) || 0,
                bid: parseFloat(t.bidPrice) || 0,
                ask: parseFloat(t.askPrice) || 0,
                trades: parseInt(t.count) || 0,
                // funding/mark/nextFunding come from premiumIndex separately
            };
        }
        if (!symbol.endsWith('USDT') && !symbol.endsWith('USDC') && !symbol.endsWith('BTC')) return null;
        return {
            symbol, base: symbol.replace(/USDT$|USDC$|BTC$/, ''), quote: _extractQuote(symbol),
            price: parseFloat(t.lastPrice) || 0,
            change: parseFloat(t.priceChangePercent) || 0,
            volume: parseFloat(t.quoteVolume) || 0,
            high: parseFloat(t.highPrice) || 0,
            low: parseFloat(t.lowPrice) || 0,
            bid: parseFloat(t.bidPrice) || 0,
            ask: parseFloat(t.askPrice) || 0,
            trades: parseInt(t.count) || 0,
        };
    }
    if (exchange === 'bybit') {
        const symbol = t.symbol;
        if (marketType === 'futures') {
            if (!symbol.endsWith('USDT')) return null;
            return {
                symbol, base: symbol.replace(/USDT$/, ''), quote: 'USDT',
                price: parseFloat(t.lastPrice) || 0,
                change: (parseFloat(t.price24hPcnt) || 0) * 100,
                volume: parseFloat(t.turnover24h) || 0,
                high: parseFloat(t.highPrice24h) || 0,
                low: parseFloat(t.lowPrice24h) || 0,
                bid: parseFloat(t.bid1Price) || 0,
                ask: parseFloat(t.ask1Price) || 0,
                funding: parseFloat(t.fundingRate) || 0,
                openInterest: parseFloat(t.openInterest) || 0,  // already quote (USDT) for linear
                markPrice: parseFloat(t.markPrice) || 0,
                nextFundingTime: parseInt(t.nextFundingTime) || 0,
            };
        }
        if (!symbol.endsWith('USDT') && !symbol.endsWith('USDC') && !symbol.endsWith('BTC')) return null;
        return {
            symbol, base: symbol.replace(/USDT$|USDC$|BTC$/, ''), quote: _extractQuote(symbol),
            price: parseFloat(t.lastPrice) || 0,
            change: (parseFloat(t.price24hPcnt) || 0) * 100,
            volume: parseFloat(t.turnover24h) || 0,
            high: parseFloat(t.highPrice24h) || 0,
            low: parseFloat(t.lowPrice24h) || 0,
            bid: parseFloat(t.bid1Price) || 0,
            ask: parseFloat(t.ask1Price) || 0,
        };
    }
    if (exchange === 'okx') {
        const parts = t.instId.split('-');           // ["BTC","USDT","SWAP"] | ["BTC","USDT"]
        const base = parts[0];
        const quote = parts[1] || 'USDT';
        const isSwap = t.instId.endsWith('-SWAP');
        const symbol = t.instId.replace(/-/g, '');   // "BTCUSDT" (SWAP stripped → "BTCUSDTSWAP"? guard below)

        if (marketType === 'futures') {
            if (!isSwap || quote !== 'USDT') return null;
            const cleanSymbol = base + quote;        // "BTCUSDT"
            const last = parseFloat(t.last) || 0;
            const open24h = parseFloat(t.open24h) || last || 1;
            return {
                symbol: cleanSymbol, base, quote,
                price: last,
                change: ((last - open24h) / open24h) * 100,
                volume: parseFloat(t.volCcy24h) || 0,
                high: parseFloat(t.high24h) || 0,
                low: parseFloat(t.low24h) || 0,
                bid: parseFloat(t.bidPx) || 0,
                ask: parseFloat(t.askPx) || 0,
            };
        }
        if (isSwap || (quote !== 'USDT' && quote !== 'USDC' && quote !== 'BTC')) return null;
        const last = parseFloat(t.last) || 0;
        const open24h = parseFloat(t.open24h) || last || 1;
        return {
            symbol: base + quote, base, quote,
            price: last,
            change: ((last - open24h) / open24h) * 100,
            volume: parseFloat(t.volCcy24h) || 0,
            high: parseFloat(t.high24h) || 0,
            low: parseFloat(t.low24h) || 0,
            bid: parseFloat(t.bidPx) || 0,
            ask: parseFloat(t.askPx) || 0,
        };
    }
    return null;
}

function _okxInstId(symbol, marketType) {
    const quote = state.get('quote') || 'USDT';
    let inst = symbol.endsWith(quote) ? `${symbol.slice(0, -quote.length)}-${quote}` : `${symbol}-${quote}`;
    if (marketType === 'futures') inst += '-SWAP';
    return inst;
}

function _extractQuote(s) {
    for (const q of CONFIG.quoteCurrencies) { if (s.endsWith(q)) return q; }
    return 'USDT';
}

// ============================================================
//  WS MESSAGE ROUTING
// ============================================================
function _handleWSMessages({ exchange, messages }) {
    const marketType = state.get('marketType');
    for (let i = 0; i < messages.length; i++) {
        const msg = messages[i];

        // ── Kline (chart) ──
        if (_isKlineMessage(exchange, msg)) {
            _processKlineMessage(exchange, msg);
            continue;
        }

        // ── Binance combined-stream payloads carry __stream tag ──
        if (exchange === 'binance') {
            const stream = msg.__stream || '';
            if (stream.startsWith('!markPrice') || msg.e === 'markPriceUpdate') {
                _processBinanceMarkPrice(msg, marketType);
                continue;
            }
            if (stream.startsWith('!forceOrder') || msg.e === 'forceOrder') {
                _processBinanceForceOrder(msg);
                continue;
            }
            // ticker array (24hrTicker for all symbols) — spot raw array or futures !ticker@arr
            const tickers = _parseBinanceTickerArray(msg, marketType);
            if (tickers) {
                store.batchUpsert('binance', tickers);
            }
            continue;
        }

        // ── Bybit / OKX ticker WS (best-effort; main feed is REST poll) ──
        const parsed = _parseWsTicker(exchange, msg, marketType);
        if (parsed) store.batchUpsert(exchange, Array.isArray(parsed) ? parsed : [parsed]);
    }
    perf.trackUpdate();
    _scheduleRender();
}

function _isKlineMessage(exchange, msg) {
    if (exchange === 'binance') return msg.e === 'kline' || (msg.__stream || '').includes('@kline_');
    if (exchange === 'bybit') return msg.topic && msg.topic.startsWith('kline.');
    if (exchange === 'okx') return msg.arg && msg.arg.channel && msg.arg.channel.startsWith('candle');
    return false;
}

function _parseBinanceTickerArray(msg, marketType) {
    // !ticker@arr delivers an array of 24hrTicker objects.
    const arr = Array.isArray(msg) ? msg : null;
    if (!arr || arr.length === 0 || !arr[0] || !arr[0].s) return null;
    const out = new Array(arr.length);
    for (let i = 0; i < arr.length; i++) {
        const t = arr[i];
        out[i] = {
            symbol: t.s,
            base: t.s.replace(/USDT$|BUSD$|BTC$|ETH$|USDC$/, ''),
            quote: _extractQuote(t.s),
            price: +t.c,
            change: +t.P,
            volume: +t.q,
            high: +t.h,
            low: +t.l,
            bid: +t.b,
            ask: +t.a,
            trades: +t.n || 0,
            spread: _calcSpread(+t.b, +t.a),
            volatility: _calcVolat(+t.h, +t.l, +t.c),
        };
    }
    return out;
}

function _processBinanceMarkPrice(msg, marketType) {
    if (marketType !== 'futures') return;
    // !markPrice@arr@1s delivers an array; a single object also possible.
    const list = Array.isArray(msg) ? msg : [msg];
    const patch = [];
    for (const m of list) {
        if (!m || !m.s) continue;
        patch.push({
            symbol: m.s, base: m.s.replace(/USDT$/, ''), quote: 'USDT',
            funding: parseFloat(m.r) || 0,
            nextFundingTime: parseInt(m.T) || 0,
            markPrice: parseFloat(m.p) || 0,
        });
    }
    if (patch.length) store.batchUpsert('binance', patch);
}

function _processBinanceForceOrder(msg) {
    // !forceOrder@arr delivers an array of forceOrder events.
    const list = Array.isArray(msg) ? msg : [msg];
    for (const e of list) {
        const o = e.o;
        if (!o || !o.s) continue;
        const idx = store.getIndex('binance', o.s);
        if (idx < 0) continue;
        const price = parseFloat(o.ap) || parseFloat(o.p) || 0;
        const qty = parseFloat(o.q) || 0;
        const usd = price * qty;
        // SELL = long position liquidated; BUY = short position liquidated
        const side = o.S === 'SELL' ? 'long' : 'short';
        store.addLiquidation(idx, side, usd, parseInt(o.T) || Date.now());
        // Alert ticker on sizable liquidations
        if (usd >= CONFIG.alerts.liqMinUsd) {
            _pushAlert(`LIQ ${side === 'long' ? 'LONG' : 'SHORT'} ${o.s} ${formatVolume(usd)}$`,
                       side === 'long' ? 'red' : 'green');
        }
    }
}

function _parseWsTicker(exchange, msg, marketType) {
    if (exchange === 'bybit' && msg.topic === 'tickers' && msg.data) {
        const t = msg.data;
        const base = {
            symbol: t.symbol, base: t.symbol.replace(/USDT$|BTC$/, ''), quote: _extractQuote(t.symbol),
            price: +t.lastPrice, change: (+t.price24hPcnt) * 100, volume: +t.turnover24h,
            high: +t.highPrice24h, low: +t.lowPrice24h, bid: +t.bid1Price, ask: +t.ask1Price,
            spread: _calcSpread(+t.bid1Price, +t.ask1Price),
            volatility: _calcVolat(+t.highPrice24h, +t.lowPrice24h, +t.lastPrice),
        };
        if (marketType === 'futures') {
            base.funding = parseFloat(t.fundingRate) || 0;
            base.openInterest = parseFloat(t.openInterest) || 0;
            base.markPrice = parseFloat(t.markPrice) || 0;
            base.nextFundingTime = parseInt(t.nextFundingTime) || 0;
        }
        return base;
    }
    if (exchange === 'okx' && msg.arg?.channel === 'tickers' && msg.data?.[0]) {
        const t = msg.data[0];
        const last = +t.last;
        const open24h = +t.open24h || last || 1;
        const instId = t.instId;
        const symbol = instId.replace(/-/g, '');
        return {
            symbol, base: instId.split('-')[0], quote: instId.split('-')[1] || 'USDT',
            price: last, change: ((last - open24h) / open24h) * 100,
            volume: +t.volCcy24h, high: +t.high24h, low: +t.low24h,
            bid: +t.bidPx, ask: +t.askPx,
            spread: _calcSpread(+t.bidPx, +t.askPx),
            volatility: _calcVolat(+t.high24h, +t.low24h, last),
        };
    }
    return null;
}

function _processKlineMessage(exchange, msg) {
    if (!chartInstance) return;
    let time, open, high, low, close, volume;

    if (exchange === 'binance') {
        const k = msg.k; if (!k) return;
        time = k.t; open = +k.o; high = +k.h; low = +k.l; close = +k.c; volume = +k.v;
    } else if (exchange === 'bybit') {
        const d = msg.data?.[0]; if (!d) return;
        time = parseInt(d.start); open = +d.open; high = +d.high; low = +d.low; close = +d.close; volume = +d.volume;
    } else if (exchange === 'okx') {
        const d = msg.data?.[0]; if (!d) return;
        time = parseInt(d[0]); open = +d[1]; high = +d[2]; low = +d[3]; close = +d[4]; volume = +d[5];
    } else return;

    chartInstance.addCandle({ time, open, high, low, close, volume });
}

function _calcSpread(b, a) { return (!b || !a || b === 0) ? 0 : ((a - b) / b) * 100; }
function _calcVolat(h, l, p) { return (!p || p === 0) ? 0 : ((h - l) / p) * 100; }

// ============================================================
//  FILTER / SORT / RENDER (throttled)
// ============================================================
function _scheduleRender() {
    if (_renderScheduled) return;
    _renderScheduled = true;
    clearTimeout(_renderTimer);
    _renderTimer = setTimeout(() => {
        _renderScheduled = false;
        _runFilterSortImmediate();
    }, RENDER_THROTTLE_MS);
}

function _runFilterSortImmediate() {
    const s = state.raw();
    const f = state.raw().filters;
    currentIndices = store.getFilteredIndices({
        exchange: s.exchange, quote: s.quote,
        volumeMin: f.volumeMin, changeMin: f.changeMin, changeMax: f.changeMax,
        fundingMin: f.fundingMin, fundingMax: f.fundingMax,
        oiMin: f.oiMin, liqMin: f.liqMin, lsMin: f.lsMin, lsMax: f.lsMax,
        searchQuery: s.searchQuery,
    });
    if (s.sortBy) store.sortIndices(currentIndices, s.sortBy, s.sortDir);

    state.set('totalItems', currentIndices.length);
    _updateView();
}

function _updateView() {
    const s = state.raw();

    if (virtualScroll) virtualScroll.setData(currentIndices);

    const stats = store.computeStats(currentIndices);
    document.getElementById('stat-pairs').textContent = stats.totalPairs;
    document.getElementById('stat-up').textContent = stats.gainers;
    document.getElementById('stat-down').textContent = stats.losers;
    document.getElementById('stat-vol').textContent = '$' + formatVolume(stats.totalVolume);
    document.getElementById('results-count').textContent = stats.totalPairs;

    _showEmpty(currentIndices.length === 0);

    if (!_initialChartLoaded && currentIndices.length > 0) {
        const firstRow = store.getRow(currentIndices[0]);
        if (firstRow) {
            _loadChart(s.exchange, firstRow.symbol);
            _initialChartLoaded = true;
        }
    }
}

// ============================================================
//  CONNECTION STATUS + STATUS BAR (latency / fps)
// ============================================================
function _setConnected(connected) {
    state.set('isConnected', connected);
    const dot = document.querySelector('.topbar__conn-dot');
    const txt = document.querySelector('.topbar__conn-text');
    if (dot) dot.classList.toggle('topbar__conn-dot--online', connected);
    if (txt) txt.textContent = connected ? 'Online' : 'Offline';
}

function _updateStatusBar() {
    const s = state.raw();
    const sbExch = document.getElementById('sb-exchange');
    const sbPairs = document.getElementById('sb-pairs');
    const sbPage = document.getElementById('sb-page');
    const sbLatency = document.getElementById('sb-latency');
    const sbFps = document.getElementById('sb-fps');

    if (sbExch) sbExch.textContent = `${(s.exchange || 'binance').toUpperCase()} ${(s.marketType || 'spot').toUpperCase()}`;
    if (sbPairs) sbPairs.textContent = `${currentIndices.length} пар`;
    if (sbPage) sbPage.textContent = `Стр ${s.page}`;

    // Latency proxy: ms since last WS message
    if (sbLatency) {
        const stats = wsManager.getStats();
        if (stats.connected && stats.msSinceLastMsg !== Infinity) {
            const ms = Math.round(stats.msSinceLastMsg);
            sbLatency.textContent = `WS: ${ms}ms`;
            sbLatency.style.color = ms < 1000 ? '' : '#ef4444';
        } else if (stats.connected) {
            sbLatency.textContent = 'WS: idle';
        } else {
            sbLatency.textContent = 'WS: —';
        }
    }
    // FPS from perf module
    if (sbFps) {
        const m = perf.getMetrics();
        sbFps.textContent = `${m.fps} FPS · ${m.updatesPerSec} upd/s`;
        sbFps.style.color = m.fps >= 55 ? '#22c55e' : m.fps >= 30 ? '#f59e0b' : '#ef4444';
    }
}

// ============================================================
//  EMPTY STATE
// ============================================================
function _showEmpty(show) {
    const el = document.getElementById('empty-state');
    if (el) el.style.display = show ? 'flex' : 'none';
}

// ============================================================
//  ALERTS TICKER (running line)
// ============================================================
function _initAlertsTicker() {
    // placeholder already in HTML
}

function _pushAlert(text, color) {
    _alertItems.unshift({ text, color, ts: Date.now() });
    if (_alertItems.length > CONFIG.alerts.maxItems) _alertItems.length = CONFIG.alerts.maxItems;
    _renderAlertsTicker();
}

function _renderAlertsTicker() {
    const container = document.getElementById('ticker-content');
    if (!container) return;
    if (_alertItems.length === 0) {
        container.innerHTML = '<span class="ticker-bar__placeholder">Ожидание сигналов...</span>';
        return;
    }
    container.innerHTML = _alertItems.map(a =>
        `<span class="ticker-bar__item ticker-bar__item--${a.color}">${a.text}</span>`
    ).join('<span class="ticker-bar__sep">•</span>');
}

// ============================================================
//  EXPORT CSV
// ============================================================
function _exportCSV() {
    if (currentIndices.length === 0) { toast.warning('Нет данных'); return; }
    const rows = ['Пара,Цена,Изм%,Объём,OI$,$Фандинг%,Ликв Long$,Ликв Short$,L/S'];
    for (let i = 0; i < currentIndices.length; i++) {
        const r = store.getRow(currentIndices[i]);
        rows.push([
            r.symbol, r.price, r.change.toFixed(2),
            r.volume.toFixed(0), r.openInterestUsd.toFixed(0),
            (r.funding * 100).toFixed(4),
            r.liqLongUsd.toFixed(0), r.liqShortUsd.toFixed(0),
            r.longShortRatio.toFixed(2),
        ].join(','));
    }
    const blob = new Blob([rows.join('\n')], { type: 'text/csv' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `scalp_${state.get('exchange')}_${new Date().toISOString().slice(0,10)}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
    toast.success(`Экспорт: ${currentIndices.length} записей`);
}

// ============================================================
//  START
// ============================================================
document.addEventListener('DOMContentLoaded', init);
