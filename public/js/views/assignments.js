import {
  $, $$, esc, val, qs, fmtDate, fmtDuration, debounce, titleCase, emptyState,
} from '../util.js';
import { api, download } from '../api.js';
import { store } from '../store.js';
import {
  tableHead, pager, bindSort, assignDialog, endAssignmentDialog, editAssignmentDialog,
} from './shared.js';

const COLUMNS = [
  { label: 'Asset',      sort: 'asset_name' },
  { label: 'User',       sort: 'display_name' },
  { label: 'Department' },
  { label: 'Location',   sort: 'location_name' },
  { label: 'From',       sort: 'start_date' },
  { label: 'To',         sort: 'end_date' },
  { label: 'Duration',   sort: 'days_held', cls: 'num' },
  { label: 'Type' },
  { label: '' },
];

const state = {
  page: 1,
  sort: { column: 'start_date', dir: 'desc' },
  filters: {},
  rows: [],
};

export default {
  async render(root, route) {
    state.filters = {
      q: route.query.q ?? state.filters.q ?? '',
      state: route.query.state ?? state.filters.state ?? '',
      type: route.query.type || '',
      from: route.query.from || '',
      to: route.query.to || '',
    };
    if (route.query.q !== undefined || route.query.state !== undefined) state.page = 1;

    root.innerHTML = `
      <div class="view-head">
        <div>
          <h1>Assignment history</h1>
          <div class="sub">Every user-to-asset assignment ever recorded, current and closed.</div>
        </div>
        <div class="actions">
          <button class="btn" data-act="export">Export CSV</button>
          ${store.canEdit ? '<button class="btn btn-primary" data-act="new">＋ New assignment</button>' : ''}
        </div>
      </div>

      <div class="card">
        <div class="filters">
          <div class="field grow">
            <label>Search</label>
            <input data-f="q" value="${esc(state.filters.q)}" placeholder="Asset name, user, serial number…">
          </div>
          <div class="field">
            <label>State</label>
            <select data-f="state">
              <option value="">Current and past</option>
              <option value="active" ${state.filters.state === 'active' ? 'selected' : ''}>Currently assigned</option>
              <option value="ended"  ${state.filters.state === 'ended' ? 'selected' : ''}>Ended</option>
            </select>
          </div>
          <div class="field">
            <label>Type</label>
            <select data-f="type">
              <option value="">Any type</option>
              ${['primary', 'shared', 'temporary', 'loaner'].map((t) =>
                `<option value="${t}" ${state.filters.type === t ? 'selected' : ''}>${esc(titleCase(t))}</option>`).join('')}
            </select>
          </div>
          <div class="field">
            <label>Active on or after</label>
            <input data-f="from" type="date" value="${esc(state.filters.from)}">
          </div>
          <div class="field">
            <label>Started on or before</label>
            <input data-f="to" type="date" value="${esc(state.filters.to)}">
          </div>
          <div class="right"><button class="btn" data-act="clear">Clear</button></div>
        </div>
        <div id="assignments-body"></div>
      </div>`;

    for (const field of $$('[data-f]', root)) {
      const isText = field.tagName === 'INPUT' && field.type !== 'date';
      const handler = () => { state.filters[field.dataset.f] = field.value.trim(); state.page = 1; load(root); };
      field.addEventListener(isText ? 'input' : 'change', isText ? debounce(handler, 300) : handler);
    }

    root.addEventListener('click', async (event) => {
      if (event.target.closest('[data-act=new]')) {
        if (await assignDialog({})) load(root, true);
        return;
      }
      if (event.target.closest('[data-act=export]')) {
        download(`/api/assignments/export${qs(store.scoped(state.filters))}`);
        return;
      }
      if (event.target.closest('[data-act=clear]')) {
        state.filters = { q: '', state: '', type: '', from: '', to: '' };
        for (const field of $$('[data-f]', root)) field.value = '';
        state.page = 1;
        load(root);
        return;
      }

      const endBtn = event.target.closest('[data-end]');
      if (endBtn) {
        event.stopPropagation();
        const record = state.rows.find((r) => r.id === Number(endBtn.dataset.end));
        if (await endAssignmentDialog(record)) load(root, true);
        return;
      }

      const editBtn = event.target.closest('[data-edit]');
      if (editBtn) {
        event.stopPropagation();
        const record = state.rows.find((r) => r.id === Number(editBtn.dataset.edit));
        if (await editAssignmentDialog(record)) load(root, true);
        return;
      }

      const goAsset = event.target.closest('[data-go-asset]');
      if (goAsset) { location.hash = `#/asset/${goAsset.dataset.goAsset}`; return; }

      const goUser = event.target.closest('[data-go-user]');
      if (goUser) { location.hash = `#/users/${goUser.dataset.goUser}`; }
    });

    await load(root);
  },
};

async function load(root, refresh = false) {
  const body = $('#assignments-body', root);
  body.innerHTML = '<div style="padding:16px"><div class="skeleton" style="height:180px"></div></div>';

  const result = await api.assignments(qs(store.scoped({
    ...state.filters,
    page: state.page,
    sort: state.sort.column,
    dir: state.sort.dir,
    limit: 50,
  })));
  state.rows = result.rows;

  if (result.total === 0) {
    body.innerHTML = emptyState({
      title: 'No assignment records match',
      message: 'Assign an asset to somebody and the history will start building here.',
      action: store.canEdit ? '<button class="btn btn-primary" data-act="new">＋ New assignment</button>' : '',
    });
    return;
  }

  body.innerHTML = `
    <div class="table-wrap">
      <table class="data">
        <thead>${tableHead(COLUMNS, state.sort)}</thead>
        <tbody>
          ${result.rows.map((a) => `
            <tr>
              <td>
                <div class="row-stack">
                  <button class="link-btn primary-cell" data-go-asset="${a.asset_id}">${esc(a.asset_name)}</button>
                  <span class="sub-cell">${a.serial_number ? `S/N ${esc(a.serial_number)}` : val(a.model)}</span>
                </div>
              </td>
              <td>
                <div class="row-stack">
                  <button class="link-btn primary-cell" data-go-user="${a.user_id}">${esc(a.display_name || a.username)}</button>
                  <span class="sub-cell mono">${esc(a.username)}</span>
                </div>
              </td>
              <td>${val(a.user_department || a.asset_department)}</td>
              <td><span class="pill-loc">${esc(a.location_code)}</span></td>
              <td class="nowrap">${esc(fmtDate(a.start_date))}</td>
              <td class="nowrap">${a.end_date
                ? esc(fmtDate(a.end_date))
                : '<span class="badge ok"><span class="dot"></span>Current</span>'}</td>
              <td class="num nowrap">${esc(fmtDuration(a.days_held))}</td>
              <td>${a.assignment_type === 'primary'
                ? '<span class="faint small">Primary</span>'
                : `<span class="badge">${esc(titleCase(a.assignment_type))}</span>`}</td>
              <td class="actions">
                ${store.canEdit && a.is_active ? `<button class="btn btn-sm" data-end="${a.id}">Release</button>` : ''}
                ${store.canEdit ? `<button class="btn btn-sm btn-ghost" data-edit="${a.id}">Edit</button>` : ''}
              </td>
            </tr>`).join('')}
        </tbody>
      </table>
    </div>`;

  body.appendChild(pager(result, (page) => { state.page = page; load(root); }));
  bindSort(body, state.sort, () => load(root));

  if (refresh) window.dispatchEvent(new CustomEvent('portal:refresh'));
}
