/* ============================================================
   CryptoScalp — Toast Notifications Module
   ============================================================ */

let _container = null;

export function init() {
    _container = document.getElementById('toast-container');
}

/**
 * Show a toast notification.
 * @param {string} message
 * @param {'info'|'success'|'error'|'warning'} [type='info']
 * @param {number} [duration=3000] — ms before auto-dismiss
 */
export function show(message, type = 'info', duration = 3000) {
    if (!_container) return;

    const toast = document.createElement('div');
    toast.className = `toast toast--${type}`;

    const icons = {
        success: '✓',
        error: '✕',
        warning: '⚠',
        info: 'ℹ',
    };

    toast.innerHTML = `
        <span class="toast__icon">${icons[type] || icons.info}</span>
        <span class="toast__msg">${message}</span>
    `;

    _container.appendChild(toast);

    // Auto-dismiss
    setTimeout(() => {
        toast.style.animation = 'slideOutRight 0.3s ease forwards';
        setTimeout(() => toast.remove(), 300);
    }, duration);
}

export function success(msg, duration) { show(msg, 'success', duration); }
export function error(msg, duration) { show(msg, 'error', duration); }
export function warning(msg, duration) { show(msg, 'warning', duration); }
export function info(msg, duration) { show(msg, 'info', duration); }

export default { init, show, success, error, warning, info };
