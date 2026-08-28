import {
  $, $$, esc, val, qs, fmtDate, fmtBytes, debounce, emptyState, modal, toast, assetGlyph,
} from '../util.js';
import { api, download } from '../api.js';
import { store } from '../store.js';
import { tableHead, pager, bindSort } from './shared.js';

const COLUMNS = [
  { label: 'Software',   sort: 'name' },
  { label: 'Publisher',  sort: 'publisher' },
  { label: 'Installations', sort: 'installs', cls: 'num' },
  { label: 'Versions',   sort: 'versions', cls: 'num' },
  { label: 'Newest version', sort: 'newest_version' },
  { label: '' },
];

const state = { page: 1, sort: { column: 'installs', dir: 'desc' }, filters: {}, rows: [] };

export default {
  async render(root, route) {
    // #/software?name=X opens the drill-down straight away.
    if (route.query.name) {
      await openTitle(route.query.name);
      location.hash = '#/software';
      return;
    }

    state.filters = { q: route.query.q ?? state.filters.q ?? '', publisher: '' };

    const publishers = await api.get('/api/software/publishers');

    root.innerHTML = `
      <div class="view-head">
        <div>
          <h1>Software</h1>
          <div class="sub">Every title found by the scanner, with how many machines it is installed on.</div>
        </div>
        <div class="actions">
          <button class="btn" data-act="export">Export CSV</button>
        </div>
      </div>

      <div class="card">
        <div class="filters">
          <div class="field grow">
            <label>Search</label>
            <input data-f="q" value="${esc(state.filters.q)}" placeholder="Software title or publisher…">
          </div>
          <div class="field">
            <label>Publisher</label>
            <select data-f="publisher">
              <option value="">All publishers</option>
              ${publishers.map((p) => `<option>${esc(p.publisher)}</option>`).join('')}
            </select>
          </div>
          <div class="right"><button class="btn" data-act="clear">Clear</button></div>
        </div>
        <div id="software-body"></div>
      </div>`;

    for (const field of $$('[data-f]', root)) {
      const handler = () => { state.filters[field.dataset.f] = field.value.trim(); state.page = 1; load(root); };
      field.addEventListener(field.tagName === 'SELECT' ? 'change' : 'input',
        field.tagName === 'SELECT' ? handler : debounce(handler, 300));
    }

    root.addEventListener('click', async (event) => {
      if (event.target.closest('[data-act=export]')) {
        download(`/api/software/export${qs(store.scoped(state.filters))}`);
        return;
      }
      if (event.target.closest('[data-act=clear]')) {
        state.filters = { q: '', publisher: '' };
        for (const field of $$('[data-f]', root)) field.value = '';
        state.page = 1;
        load(root);
        return;
      }
      const row = event.target.closest('[data-title]');
      if (row) await openTitle(row.dataset.title);
    });

    await load(root);
  },
};

async function load(root) {
  const body = $('#software-body', root);
  body.innerHTML = '<div style="padding:16px"><div class="skeleton" style="height:200px"></div></div>';

  const result = await api.software(qs(store.scoped({
    ...state.filters, page: state.page, sort: state.sort.column, dir: state.sort.dir, limit: 50,
  })));
  state.rows = result.rows;

  if (result.total === 0) {
    body.innerHTML = emptyState({
      icon: 'box',
      title: 'No software recorded yet',
      message: 'Software appears here once a scan has read it from your machines.',
      action: store.isAdmin ? '<a class="btn btn-primary" href="#/scan">Set up a scan</a>' : '',
    });
    return;
  }

  const peak = Math.max(...result.rows.map((r) => r.installs), 1);

  body.innerHTML = `
    <div class="table-wrap">
      <table class="data">
        <thead>${tableHead(COLUMNS, state.sort)}</thead>
        <tbody>
          ${result.rows.map((s) => `
            <tr class="clickable" data-title="${esc(s.name)}">
              <td class="primary-cell">${esc(s.name)}</td>
              <td class="small trunc">${val(s.publisher)}</td>
              <td class="num">
                <div class="row" style="gap:8px;flex-wrap:nowrap;justify-content:flex-end">
                  <span class="bar-mini"><i style="width:${(s.installs / peak) * 100}%"></i></span>
                  <b>${s.installs}</b>
                </div>
              </td>
              <td class="num">${s.versions > 1 ? `<span class="badge warn" title="Machines are not on the same version">${s.versions}</span>` : s.versions}</td>
              <td class="mono small">${val(s.newest_version)}</td>
              <td class="actions"><button class="btn btn-sm" data-title="${esc(s.name)}">View</button></td>
            </tr>`).join('')}
        </tbody>
      </table>
    </div>`;

  body.appendChild(pager(result, (page) => { state.page = page; load(root); }));
  bindSort(body, state.sort, () => load(root));
}

/* ------------------------------------------------------- drill-down --- */

export async function openTitle(name) {
  let detail;
  try {
    detail = await api.get(`/api/software/detail?name=${encodeURIComponent(name)}`);
  } catch (err) {
    toast(err.message, 'error');
    return;
  }

  const peak = Math.max(...detail.versions.map((v) => v.installs), 1);

  await modal({
    title: detail.name,
    subtitle: `${detail.publisher || 'Unknown publisher'} · installed on ${detail.installs} machine(s)`,
    wide: true,
    body: `
      <div class="two-col" style="gap:18px">
        <div>
          <h3 style="margin-bottom:9px">Version spread</h3>
          <div class="chart-bars">
            ${detail.versions.map((v) => `
              <div class="chart-row">
                <span class="name mono" title="${esc(v.version)}">${esc(v.version)}</span>
                <span class="bar"><i style="width:${(v.installs / peak) * 100}%"></i></span>
                <span class="n">${v.installs}</span>
              </div>`).join('')}
          </div>
          ${detail.versions.length > 1
            ? '<p class="small muted" style="margin-top:10px">More than one version is in use. The oldest builds are usually the ones worth chasing.</p>'
            : ''}
        </div>
        <div>
          <h3 style="margin-bottom:9px">Where it is installed</h3>
          <div class="row" style="margin-bottom:8px">
            <input class="asset-filter" placeholder="Filter machines…" style="max-width:100%">
          </div>
          <div class="table-wrap" style="max-height:340px;overflow-y:auto">
            <table class="data">
              <thead><tr><th>Asset</th><th>Version</th><th>Assigned to</th><th>Location</th></tr></thead>
              <tbody>
                ${detail.assets.map((a) => `
                  <tr data-row="${esc((a.name + ' ' + (a.assigned_to || '')).toLowerCase())}">
                    <td><button class="link-btn" data-open-asset="${a.id}">${assetGlyph(a.asset_type)} ${esc(a.name)}</button></td>
                    <td class="mono small">${val(a.version)}</td>
                    <td class="small trunc">${val(a.assigned_to)}</td>
                    <td><span class="pill-loc">${esc(a.location_code)}</span></td>
                  </tr>`).join('')}
              </tbody>
            </table>
          </div>
        </div>
      </div>`,
    footer: `
      <button class="btn left" data-act="filter-assets" type="button">Show these in Assets</button>
      ${store.isAdmin ? '<button class="btn btn-danger" data-act="uninstall" type="button">Uninstall…</button>' : ''}
      <button class="btn btn-primary" data-act="close" type="button">Close</button>`,
    onMount(root, close) {
      root.querySelector('[data-act=close]').addEventListener('click', () => close(false));
      root.querySelector('[data-act=filter-assets]').addEventListener('click', () => {
        close(false);
        location.hash = `#/assets?software=${encodeURIComponent(detail.name)}`;
      });

      const removeBtn = root.querySelector('[data-act=uninstall]');
      if (removeBtn) removeBtn.addEventListener('click', async () => {
        const { uninstallDialog } = await import('./deploy.js');
        close(false);
        await uninstallDialog(detail.name);
      });

      const filter = root.querySelector('.asset-filter');
      filter.addEventListener('input', () => {
        const term = filter.value.trim().toLowerCase();
        for (const tr of $$('[data-row]', root)) {
          tr.hidden = term !== '' && !tr.dataset.row.includes(term);
        }
      });

      root.addEventListener('click', (event) => {
        const link = event.target.closest('[data-open-asset]');
        if (link) { close(false); location.hash = `#/asset/${link.dataset.openAsset}`; }
      });
    },
  });
}
