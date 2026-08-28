import { $, $$, esc, val, qs, fmtDateTime, relTime, debounce, titleCase, emptyState } from '../util.js';
import { api } from '../api.js';
import { pager } from './shared.js';

const state = { page: 1, filters: {} };

const ACTION_GROUPS = [
  ['user', 'Users'],
  ['computer', 'Computers'],
  ['assignment', 'Assignments'],
  ['location', 'Locations'],
  ['sync', 'Directory sync'],
  ['account', 'Portal accounts'],
  ['auth', 'Sign-in activity'],
];

export default {
  async render(root, route) {
    state.filters = {
      q: route.query.q || '',
      action: route.query.action || state.filters.action || '',
      actor: route.query.actor || '',
    };

    root.innerHTML = `
      <div class="view-head">
        <div>
          <h1>Activity log</h1>
          <div class="sub">Every change made through the portal, with who made it and when.</div>
        </div>
      </div>

      <div class="card">
        <div class="filters">
          <div class="field grow">
            <label>Search</label>
            <input data-f="q" value="${esc(state.filters.q)}" placeholder="Computer name, user, action…">
          </div>
          <div class="field">
            <label>Area</label>
            <select data-f="action">
              <option value="">Everything</option>
              ${ACTION_GROUPS.map(([key, label]) =>
                `<option value="${key}" ${state.filters.action === key ? 'selected' : ''}>${esc(label)}</option>`).join('')}
            </select>
          </div>
          <div class="field">
            <label>Performed by</label>
            <input data-f="actor" value="${esc(state.filters.actor)}" placeholder="Portal username">
          </div>
          <div class="right"><button class="btn" data-act="clear">Clear</button></div>
        </div>
        <div id="audit-body"></div>
      </div>`;

    for (const field of $$('[data-f]', root)) {
      const isText = field.tagName === 'INPUT';
      const handler = () => { state.filters[field.dataset.f] = field.value.trim(); state.page = 1; load(root); };
      field.addEventListener(isText ? 'input' : 'change', isText ? debounce(handler, 320) : handler);
    }

    root.addEventListener('click', (event) => {
      if (event.target.closest('[data-act=clear]')) {
        state.filters = { q: '', action: '', actor: '' };
        for (const field of $$('[data-f]', root)) field.value = '';
        state.page = 1;
        load(root);
      }
    });

    await load(root);
  },
};

async function load(root) {
  const body = $('#audit-body', root);
  body.innerHTML = '<div style="padding:16px"><div class="skeleton" style="height:200px"></div></div>';

  const result = await api.audit(qs({ ...state.filters, page: state.page, limit: 60 }));

  if (result.total === 0) {
    body.innerHTML = emptyState({
      icon: 'search',
      title: 'Nothing recorded',
      message: 'No activity matches these filters.',
    });
    return;
  }

  body.innerHTML = `
    <div class="table-wrap">
      <table class="data">
        <thead><tr>
          <th>When</th><th>Action</th><th>Item</th><th>What changed</th><th>By</th>
        </tr></thead>
        <tbody>
          ${result.rows.map((r) => `
            <tr>
              <td class="nowrap small" title="${esc(fmtDateTime(r.ts))}">
                <div class="row-stack">
                  <span>${esc(relTime(r.ts))}</span>
                  <span class="sub-cell">${esc(fmtDateTime(r.ts))}</span>
                </div>
              </td>
              <td><span class="badge ${toneFor(r.action)}">${esc(prettyAction(r.action))}</span></td>
              <td>${val(r.entity_label)}</td>
              <td class="small muted">${describeDetails(r.details)}</td>
              <td class="small">${esc(r.actor)}</td>
            </tr>`).join('')}
        </tbody>
      </table>
    </div>`;

  body.appendChild(pager(result, (page) => { state.page = page; load(root); }));
}

function prettyAction(action) {
  const [area, verb] = String(action).split('.');
  return `${titleCase(area)} · ${titleCase(verb || '')}`;
}

function toneFor(action) {
  if (action.endsWith('.delete') || action.endsWith('_failed') || action.endsWith('.failed')) return 'danger';
  if (action.endsWith('.create')) return 'ok';
  if (action.startsWith('sync')) return 'info';
  return '';
}

/** Render the JSON diff stored with an entry into something readable. */
function describeDetails(details) {
  if (!details) return '<span class="faint">—</span>';
  if (typeof details === 'string') return esc(details);

  const parts = [];
  for (const [key, value] of Object.entries(details)) {
    if (value === null || value === undefined) continue;
    if (value && typeof value === 'object' && 'from' in value && 'to' in value) {
      parts.push(`<b>${esc(key)}</b>: ${esc(value.from ?? '—')} → ${esc(value.to ?? '—')}`);
    } else if (typeof value === 'object') {
      continue;
    } else {
      parts.push(`<b>${esc(key)}</b>: ${esc(value)}`);
    }
  }
  if (!parts.length) return '<span class="faint">—</span>';
  const shown = parts.slice(0, 4).join(' · ');
  return shown + (parts.length > 4 ? ` <span class="faint">+${parts.length - 4} more</span>` : '');
}
