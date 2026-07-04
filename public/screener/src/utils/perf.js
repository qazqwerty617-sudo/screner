/* ============================================================
   CryptoScalp — Performance Monitor
   ============================================================
   FPS counter, latency metrics, slow frame detection.
   ============================================================ */

import { CONFIG } from '../config.js';
import { emit, Events } from '../core/event-bus.js';

let _frameCount = 0;
let _lastFpsTime = 0;
let _fps = 0;
let _frameTimes = new Float64Array(120);  // ring buffer for frame times
let _frameIdx = 0;
let _running = false;
let _rafId = 0;
let _updateCount = 0;
let _lastUpdateCountTime = 0;
let _updatesPerSec = 0;

// ── DOM element for FPS display ──
let _fpsEl = null;

/**
 * Start the performance monitor.
 */
export function start() {
    if (_running) return;
    _running = true;
    _lastFpsTime = performance.now();
    _lastUpdateCountTime = performance.now();
    _tick(performance.now());
    // FPS is now rendered into the status bar (#sb-fps) by app.js,
    // so we no longer create the floating overlay element.
}

/**
 * Stop the performance monitor.
 */
export function stop() {
    _running = false;
    if (_rafId) cancelAnimationFrame(_rafId);
    if (_fpsEl) {
        _fpsEl.remove();
        _fpsEl = null;
    }
}

/**
 * Call this whenever a data update is received (for updates/sec metric).
 */
export function trackUpdate() {
    _updateCount++;
}

/**
 * Get current metrics.
 */
export function getMetrics() {
    return {
        fps: _fps,
        avgFrameTime: _getAvgFrameTime(),
        updatesPerSec: _updatesPerSec,
    };
}

// ── Internal tick loop ──
function _tick(now) {
    if (!_running) return;

    _frameCount++;

    // Calculate frame time
    const frameTime = now - (_frameTimes[(_frameIdx - 1 + 120) % 120] || now);
    _frameTimes[_frameIdx % 120] = now;
    _frameIdx++;

    // Log slow frames
    if (CONFIG.perf.logSlowFrames && frameTime > CONFIG.perf.slowFrameThresholdMs) {
        emit(Events.PERF_SLOW_FRAME, { frameTime, timestamp: now });
    }

    // Update FPS every interval
    const elapsed = now - _lastFpsTime;
    if (elapsed >= CONFIG.perf.fpsUpdateIntervalMs) {
        _fps = Math.round((_frameCount * 1000) / elapsed);
        _frameCount = 0;
        _lastFpsTime = now;

        // Updates per second
        const updateElapsed = now - _lastUpdateCountTime;
        if (updateElapsed >= 1000) {
            _updatesPerSec = Math.round((_updateCount * 1000) / updateElapsed);
            _updateCount = 0;
            _lastUpdateCountTime = now;
        }

        emit(Events.PERF_FPS_UPDATE, { fps: _fps, updatesPerSec: _updatesPerSec });
    }

    _rafId = requestAnimationFrame(_tick);
}

function _getAvgFrameTime() {
    const count = Math.min(_frameIdx, 120);
    if (count < 2) return 0;
    const oldest = _frameTimes[(_frameIdx - count) % 120];
    const newest = _frameTimes[(_frameIdx - 1) % 120];
    return (newest - oldest) / (count - 1);
}

function _createFpsElement() {
    _fpsEl = document.createElement('div');
    _fpsEl.id = 'perf-fps';
    _fpsEl.style.cssText = `
        position: fixed;
        bottom: 8px;
        left: 8px;
        z-index: 9999;
        padding: 4px 10px;
        border-radius: 6px;
        background: rgba(10, 11, 15, 0.85);
        border: 1px solid rgba(255,255,255,0.1);
        font-family: 'JetBrains Mono', monospace;
        font-size: 11px;
        font-weight: 600;
        color: #22c55e;
        pointer-events: none;
        backdrop-filter: blur(8px);
        user-select: none;
    `;
    _fpsEl.textContent = '-- FPS';
    document.body.appendChild(_fpsEl);
}

export default { start, stop, trackUpdate, getMetrics };
