// Small DOM / formatting helpers shared by every view.

export const $  = (selector, root = document) => root.querySelector(selector);
export const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

/** Escape a value for interpolation into an HTML template string. */
export function esc(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Render a value, or a muted dash when it is empty. */
export function val(value) {
  return value === null || value === undefined || value === ''
    ? '<span class="faint">—</span>'
    : esc(value);
}

export function el(html) {
  const template = document.createElement('template');
  template.innerHTML = html.trim();
  return template.content.firstElementChild;
}

/* ------------------------------------------------------------ format --- */

export function fmtDate(value) {
  if (!value) return '';
  const date = new Date(value.length <= 10 ? `${value}T00:00:00` : value.replace(' ', 'T') + 'Z');
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: '2-digit' });
}

export function fmtDateTime(value) {
  if (!value) return '';
  const date = new Date(value.includes('T') ? value : value.replace(' ', 'T') + 'Z');
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString(undefined, {
    year: 'numeric', month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit',
  });
}

export function relTime(value) {
  if (!value) return '';
  const date = new Date(value.includes('T') ? value : value.replace(' ', 'T') + 'Z');
  if (Number.isNaN(date.getTime())) return value;
  const seconds = Math.round((Date.now() - date.getTime()) / 1000);
  const units = [
    [60, 'second', 1],
    [3600, 'minute', 60],
    [86400, 'hour', 3600],
    [2592000, 'day', 86400],
    [31536000, 'month', 2592000],
    [Infinity, 'year', 31536000],
  ];
  if (seconds < 45) return 'just now';
  for (const [limit, unit, divisor] of units) {
    if (Math.abs(seconds) < limit) {
      const n = Math.round(seconds / divisor);
      return `${n} ${unit}${n === 1 ? '' : 's'} ago`;
    }
  }
  return fmtDate(value);
}

export function fmtDuration(days) {
  if (days === null || days === undefined) return '';
  const n = Number(days);
  if (!Number.isFinite(n)) return '';
  if (n < 1) return 'today';
  if (n < 60) return `${n} day${n === 1 ? '' : 's'}`;
  if (n < 730) return `${Math.round(n / 30.44)} months`;
  return `${(n / 365.25).toFixed(1)} years`;
}

/** Bytes as GB/TB. Storage vendors' powers of ten would confuse admins here. */
export function fmtBytes(bytes, { decimals = 1 } = {}) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  const power = Math.min(Math.floor(Math.log(n) / Math.log(1024)), units.length - 1);
  const value = n / 1024 ** power;
  const places = power <= 1 ? 0 : (value >= 100 ? 0 : decimals);
  return `${value.toFixed(places)} ${units[power]}`;
}

export function fmtUptime(seconds) {
  const n = Number(seconds);
  if (!Number.isFinite(n) || n <= 0) return '';
  const days = Math.floor(n / 86400);
  const hours = Math.floor((n % 86400) / 3600);
  const minutes = Math.floor((n % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

export function fmtMhz(mhz) {
  const n = Number(mhz);
  if (!Number.isFinite(n) || n <= 0) return '';
  return n >= 1000 ? `${(n / 1000).toFixed(2)} GHz` : `${n} MHz`;
}

/** A small glyph per asset type so lists scan quickly. */
const TYPE_GLYPH = {
  windows: '🖥️', server: '🗄️', linux: '🐧', mac: '🍏', vm: '📦',
  printer: '🖨️', switch: '🔀', router: '📡', firewall: '🛡️', nas: '💾',
  ups: '🔋', access_point: '📶', ip_phone: '☎️', camera: '📷',
  mobile: '📱', monitor: '🖵', other: '❔', unknown: '❔',
};
export const assetGlyph = (type) => TYPE_GLYPH[type] || TYPE_GLYPH.unknown;

const TYPE_LABEL = {
  windows: 'Windows', server: 'Server', linux: 'Linux', mac: 'Mac', vm: 'Virtual machine',
  printer: 'Printer', switch: 'Switch', router: 'Router', firewall: 'Firewall',
  nas: 'NAS', ups: 'UPS', access_point: 'Access point', ip_phone: 'IP phone',
  camera: 'Camera', mobile: 'Mobile', monitor: 'Monitor', other: 'Other', unknown: 'Unknown',
};
export const assetTypeLabel = (type) => TYPE_LABEL[type] || titleCase(type || 'unknown');

export function todayISO() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function initials(name) {
  const parts = String(name || '?').trim().split(/\s+/).slice(0, 2);
  return parts.map((p) => p[0]).join('').toUpperCase() || '?';
}

export function titleCase(text) {
  return String(text || '').replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

/* ------------------------------------------------------------- badges --- */

const STATUS_TONE = {
  active: 'ok', spare: 'info', in_repair: 'warn', retired: '', lost: 'danger',
  disabled: 'warn', left: '',
  success: 'ok', failed: 'danger', running: 'info',
};

export function statusBadge(status) {
  if (!status) return '';
  const tone = STATUS_TONE[status] ?? '';
  return `<span class="badge ${tone}"><span class="dot"></span>${esc(titleCase(status))}</span>`;
}

export function sourceBadge(source) {
  return source === 'ad'
    ? '<span class="badge info" title="Kept up to date from Active Directory">Active Directory</span>'
    : '<span class="badge" title="Created or maintained by hand in this portal">Manual</span>';
}

/* ------------------------------------------------------------- toasts --- */

export function toast(message, kind = 'success', timeout = 5200) {
  const node = el(`
    <div class="toast ${kind}">
      <span class="msg">${esc(message)}</span>
      <button class="close" type="button" aria-label="Dismiss">&times;</button>
    </div>`);
  node.querySelector('.close').addEventListener('click', () => node.remove());
  $('#toasts').appendChild(node);
  if (timeout) setTimeout(() => node.remove(), timeout);
  return node;
}

/* -------------------------------------------------------------- modal --- */

let openModals = 0;

/**
 * Every dialog currently on screen, so the router can clear them when the page
 * changes underneath. Without this a dialog left open while you click a link in
 * the sidebar keeps floating over whatever loads next - it looks like it belongs
 * to the new page, and it swallows clicks aimed at the page behind it.
 */
const openDialogs = new Set();

export function closeOpenModals() {
  for (const close of [...openDialogs]) close(undefined);
}

/**
 * Show a modal. `render` receives a close() callback and returns HTML.
 * Resolves with whatever close(value) was called with.
 */
export function modal({ title, subtitle, body, footer, wide = false, onMount }) {
  return new Promise((resolve) => {
    const backdrop = el(`
      <div class="modal-backdrop">
        <div class="modal ${wide ? 'wide' : ''}" role="dialog" aria-modal="true">
          <div class="modal-head">
            <div>
              <h2>${esc(title)}</h2>
              ${subtitle ? `<div class="sub">${esc(subtitle)}</div>` : ''}
            </div>
            <button class="btn btn-ghost btn-icon close" type="button" aria-label="Close">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>
            </button>
          </div>
          <div class="modal-body">${body || ''}</div>
          ${footer ? `<div class="modal-foot">${footer}</div>` : ''}
        </div>
      </div>`);

    let settled = false;
    const close = (value) => {
      if (settled) return;
      settled = true;
      backdrop.remove();
      openDialogs.delete(close);
      openModals -= 1;
      if (openModals === 0) document.body.style.overflow = '';
      document.removeEventListener('keydown', onKey);
      resolve(value);
    };

    const onKey = (event) => {
      if (event.key === 'Escape') { event.stopPropagation(); close(undefined); }
    };

    backdrop.querySelector('.close').addEventListener('click', () => close(undefined));
    backdrop.addEventListener('mousedown', (event) => {
      if (event.target === backdrop) close(undefined);
    });
    document.addEventListener('keydown', onKey);

    $('#modal-root').appendChild(backdrop);
    openDialogs.add(close);
    openModals += 1;
    document.body.style.overflow = 'hidden';

    if (onMount) onMount(backdrop.querySelector('.modal'), close);

    const focusTarget = backdrop.querySelector('[autofocus]')
      || backdrop.querySelector('input:not([type=hidden]), select, textarea');
    if (focusTarget) setTimeout(() => focusTarget.focus(), 30);
  });
}

export function confirmDialog({ title, message, confirmLabel = 'Confirm', danger = false, detail }) {
  return modal({
    title,
    body: `
      <p style="margin:0">${esc(message)}</p>
      ${detail ? `<div class="inline-note">${esc(detail)}</div>` : ''}`,
    footer: `
      <button class="btn" data-act="cancel" type="button">Cancel</button>
      <button class="btn ${danger ? 'btn-danger' : 'btn-primary'}" data-act="ok" type="button">${esc(confirmLabel)}</button>`,
    onMount(root, close) {
      root.querySelector('[data-act=cancel]').addEventListener('click', () => close(false));
      root.querySelector('[data-act=ok]').addEventListener('click', () => close(true));
    },
  });
}

/* --------------------------------------------------------------- misc --- */

export function debounce(fn, wait = 280) {
  let timer;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), wait);
  };
}

/** Read a form's fields into a plain object. */
export function formData(root) {
  const out = {};
  for (const field of $$('[name]', root)) {
    if (field.type === 'checkbox') out[field.name] = field.checked;
    else out[field.name] = field.value;
  }
  return out;
}

export function qs(params) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') search.set(key, value);
  }
  const text = search.toString();
  return text ? `?${text}` : '';
}

/** Simple bar chart from [{name, value}]. */
export function barChart(rows, { max } = {}) {
  if (!rows.length) return '<p class="muted small" style="margin:0">No data yet.</p>';
  const peak = max || Math.max(...rows.map((r) => r.value), 1);
  return `<div class="chart-bars">${rows.map((r) => `
    <div class="chart-row">
      <span class="name" title="${esc(r.name)}">${esc(r.name)}</span>
      <span class="bar"><i style="width:${Math.max(2, (r.value / peak) * 100)}%"></i></span>
      <span class="n">${esc(r.value)}</span>
    </div>`).join('')}</div>`;
}

export function emptyState({ icon = 'box', title, message, action }) {
  const icons = {
    box: '<path d="M21 8v13H3V8M1 3h22v5H1zM10 12h4"/>',
    user: '<path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>',
    search: '<circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/>',
  };
  return `
    <div class="empty">
      <svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">${icons[icon] || icons.box}</svg>
      <h3>${esc(title)}</h3>
      <p>${esc(message)}</p>
      ${action || ''}
    </div>`;
}
