import {
  $, $$, esc, val, qs, fmtDate, fmtDateTime, relTime, debounce, toast, modal,
  statusBadge, sourceBadge, confirmDialog, emptyState, initials, titleCase,
} from '../util.js';
import { api, download } from '../api.js';
import { store } from '../store.js';
import { tableHead, pager, bindSort, userDialog, assignDialog, timeline } from './shared.js';

const COLUMNS = [
  { label: 'User',       sort: 'display_name' },
  { label: 'Username',   sort: 'username' },
  { label: 'Department', sort: 'department' },
  { label: 'Job title',  sort: 'title' },
  { label: 'Location',   sort: 'location_name' },
  { label: 'Assets',     sort: 'active_assets', cls: 'num' },
  { label: 'Status',     sort: 'status' },
  { label: 'Source' },
  { label: '' },
];

const state = { page: 1, sort: { column: 'display_name', dir: 'asc' }, filters: {}, rows: [] };

export default {
  async render(root, route) {
    // Deep link: #/users/42 opens the person's record straight away.
    if (route.params[0]) {
      await openUser(route.params[0]);
      location.hash = '#/users';
      return;
    }

    state.filters = {
      q: route.query.q || state.filters.q || '',
      department: route.query.department || '',
      status: route.query.status || '',
      assigned: route.query.assigned || '',
      source: route.query.source || '',
    };
    if (route.query.q !== undefined) state.page = 1;

    const facets = await api.get('/api/users/facets');

    root.innerHTML = `
      <div class="view-head">
        <div>
          <h1>Users</h1>
          <div class="sub">People from every site, whether synchronised from Active Directory or added by hand.</div>
        </div>
        <div class="actions">
          <button class="btn" data-act="export">Export CSV</button>
          ${store.canEdit ? '<button class="btn btn-primary" data-act="add">＋ Add user</button>' : ''}
        </div>
      </div>

      <div class="card">
        <div class="filters">
          <div class="field grow">
            <label>Search</label>
            <input data-f="q" value="${esc(state.filters.q)}" placeholder="Name, username, email, employee ID…">
          </div>
          <div class="field">
            <label>Department</label>
            <select data-f="department">
              <option value="">All departments</option>
              ${facets.departments.map((d) => `<option ${state.filters.department === d ? 'selected' : ''}>${esc(d)}</option>`).join('')}
            </select>
          </div>
          <div class="field">
            <label>Status</label>
            <select data-f="status">
              <option value="">Any status</option>
              ${facets.statuses.map((s) => `<option value="${s}" ${state.filters.status === s ? 'selected' : ''}>${esc(titleCase(s))}</option>`).join('')}
            </select>
          </div>
          <div class="field">
            <label>Has an asset</label>
            <select data-f="assigned">
              <option value="">Either</option>
              <option value="yes" ${state.filters.assigned === 'yes' ? 'selected' : ''}>Assigned</option>
              <option value="no"  ${state.filters.assigned === 'no' ? 'selected' : ''}>Not assigned</option>
            </select>
          </div>
          <div class="field">
            <label>Source</label>
            <select data-f="source">
              <option value="">Any source</option>
              <option value="ad"     ${state.filters.source === 'ad' ? 'selected' : ''}>Active Directory</option>
              <option value="manual" ${state.filters.source === 'manual' ? 'selected' : ''}>Manual</option>
            </select>
          </div>
          <div class="right"><button class="btn" data-act="clear">Clear</button></div>
        </div>
        <div id="users-body"></div>
      </div>`;

    bindFilters(root, () => { state.page = 1; load(root); });

    // One delegated listener for the whole view - the results table is
    // re-rendered on every load, so per-load listeners would stack up.
    root.addEventListener('click', async (event) => {
      if (event.target.closest('[data-act=add]')) {
        if (await userDialog(null)) load(root, true);
        return;
      }
      if (event.target.closest('[data-act=export]')) {
        download(`/api/users/export${qs(store.scoped(state.filters))}`);
        return;
      }
      if (event.target.closest('[data-act=clear]')) {
        state.filters = { q: '', department: '', status: '', assigned: '', source: '' };
        for (const field of $$('[data-f]', root)) field.value = '';
        state.page = 1;
        load(root);
        return;
      }

      const assign = event.target.closest('[data-assign]');
      if (assign) {
        event.stopPropagation();
        const user = state.rows.find((r) => r.id === Number(assign.dataset.assign));
        if (await assignDialog({ user })) load(root, true);
        return;
      }

      const row = event.target.closest('[data-user]');
      if (row) await openUser(row.dataset.user, () => load(root, true));
    });

    await load(root);
  },
};

function bindFilters(root, onChange) {
  for (const field of $$('[data-f]', root)) {
    const handler = () => { state.filters[field.dataset.f] = field.value.trim(); onChange(); };
    field.addEventListener(field.tagName === 'SELECT' ? 'change' : 'input',
      field.tagName === 'SELECT' ? handler : debounce(handler, 300));
  }
}

async function load(root, refreshCounts = false) {
  const body = $('#users-body', root);
  body.innerHTML = '<div style="padding:16px"><div class="skeleton" style="height:180px"></div></div>';

  const query = qs(store.scoped({
    ...state.filters,
    page: state.page,
    sort: state.sort.column,
    dir: state.sort.dir,
    limit: 50,
  }));

  const result = await api.users(query);
  state.rows = result.rows;

  if (result.total === 0) {
    body.innerHTML = emptyState({
      icon: 'user',
      title: 'No users match',
      message: 'Adjust the filters above, add somebody by hand, or run a directory sync.',
      action: store.canEdit ? '<button class="btn btn-primary" data-act="add">＋ Add user</button>' : '',
    });
    return;
  }

  body.innerHTML = `
    <div class="table-wrap">
      <table class="data">
        <thead>${tableHead(COLUMNS, state.sort)}</thead>
        <tbody>
          ${result.rows.map((u) => `
            <tr class="clickable" data-user="${u.id}">
              <td>
                <div class="row" style="gap:9px;flex-wrap:nowrap">
                  <span class="avatar">${esc(initials(u.display_name || u.username))}</span>
                  <span class="row-stack" style="min-width:0">
                    <span class="primary-cell trunc">${esc(u.display_name || u.username)}</span>
                    <span class="sub-cell trunc">${val(u.email)}</span>
                  </span>
                </div>
              </td>
              <td class="mono">${esc(u.username)}</td>
              <td>${val(u.department)}</td>
              <td class="trunc">${val(u.title)}</td>
              <td><span class="pill-loc">${esc(u.location_code)}</span></td>
              <td class="num">${u.active_assets
                ? `<span class="badge accent" title="${esc(u.current_assets || '')}">${u.active_assets}</span>`
                : '<span class="faint">0</span>'}</td>
              <td>${statusBadge(u.status)}</td>
              <td>${sourceBadge(u.source)}</td>
              <td class="actions">
                ${store.canEdit ? `<button class="btn btn-sm" data-assign="${u.id}">Assign</button>` : ''}
              </td>
            </tr>`).join('')}
        </tbody>
      </table>
    </div>`;

  body.appendChild(pager(result, (page) => { state.page = page; load(root); }));
  bindSort(body, state.sort, () => load(root));

  if (refreshCounts) window.dispatchEvent(new CustomEvent('portal:refresh'));
}

/* --------------------------------------------------------- detail view --- */

export async function openUser(id, onChanged) {
  let user;
  try {
    user = await api.user(id);
  } catch (err) {
    toast(err.message, 'error');
    return;
  }

  const active = user.assignments.filter((a) => a.is_active);
  const past = user.assignments.filter((a) => !a.is_active);
  const tl = timeline(user.assignments, {
    perspective: 'user',
    onAction: async (event) => {
      if (event.type === 'open-asset') {
        closeRef.close(false);
        location.hash = `#/asset/${event.id}`;
      }
      if (event.type === 'changed') {
        closeRef.close(true);
        await openUser(id, onChanged);
      }
    },
  });

  const closeRef = {};

  const changed = await modal({
    title: user.display_name || user.username,
    subtitle: [user.title, user.department, user.location_name].filter(Boolean).join(' · '),
    wide: true,
    body: `
      <div class="row" style="gap:7px">
        ${statusBadge(user.status)} ${sourceBadge(user.source)}
        <span class="pill-loc">${esc(user.location_name)}</span>
        ${user.locked_fields.length
          ? `<span class="badge warn" title="${esc(user.locked_fields.join(', '))}">${user.locked_fields.length} field(s) pinned against sync</span>`
          : ''}
      </div>

      <div class="detail-grid">
        ${detail('Username', user.username, true)}
        ${detail('Employee ID', user.employee_id)}
        ${detail('Email', user.email)}
        ${detail('Phone', user.phone)}
        ${detail('Job title', user.title)}
        ${detail('Department', user.department)}
        ${detail('Office', user.office)}
        ${detail('Manager', user.manager)}
        ${detail('User principal name', user.upn, true)}
        ${detail('Location', user.location_name)}
        ${detail('Last AD logon', user.ad_last_logon ? fmtDateTime(user.ad_last_logon) : null)}
        ${detail('Last synced', user.last_synced_at ? relTime(user.last_synced_at) : null)}
      </div>

      ${user.notes ? `<div><div class="detail-item"><div class="k">Notes</div><div class="v">${esc(user.notes)}</div></div></div>` : ''}

      <div>
        <h3 style="margin-bottom:4px">Assets currently held (${active.length})</h3>
        ${active.length ? `
          <div class="row" style="gap:8px;margin-bottom:10px">
            ${active.map((a) => `
              <button class="btn btn-sm" data-open-asset="${a.asset_id}">
                ${esc(a.asset_name)}<span class="faint"> · since ${esc(fmtDate(a.start_date))}</span>
              </button>`).join('')}
          </div>` : '<p class="muted small" style="margin:2px 0 10px">Nothing assigned at the moment.</p>'}

        <h3 style="margin:14px 0 9px">Full assignment history (${user.assignments.length} record${user.assignments.length === 1 ? '' : 's'}${past.length ? `, ${past.length} closed` : ''})</h3>
        <div data-timeline>${tl.html}</div>
      </div>`,
    footer: `
      ${store.canEdit ? '<button class="btn btn-danger left" data-act="delete" type="button">Delete</button>' : ''}
      <button class="btn" data-act="close" type="button">Close</button>
      ${store.canEdit ? '<button class="btn" data-act="edit" type="button">Edit details</button>' : ''}
      ${store.canEdit && user.locked_fields.length
        ? '<button class="btn" data-act="unlock" type="button">Unpin fields</button>' : ''}
      ${store.canEdit ? '<button class="btn btn-primary" data-act="assign" type="button">Assign an asset</button>' : ''}`,
    onMount(root, close) {
      closeRef.close = close;
      tl.bind($('[data-timeline]', root));

      root.addEventListener('click', async (event) => {
        const openAsset = event.target.closest('[data-open-asset]');
        if (openAsset) { close(false); location.hash = `#/asset/${openAsset.dataset.openAsset}`; return; }

        if (event.target.closest('[data-act=close]')) close(false);

        if (event.target.closest('[data-act=edit]')) {
          if (await userDialog(user)) { close(true); await openUser(id, onChanged); }
        }

        if (event.target.closest('[data-act=assign]')) {
          if (await assignDialog({ user })) { close(true); await openUser(id, onChanged); }
        }

        if (event.target.closest('[data-act=unlock]')) {
          const ok = await confirmDialog({
            title: 'Hand these fields back to Active Directory?',
            message: `${user.locked_fields.join(', ')} will be overwritten by the values in AD at the next sync.`,
            confirmLabel: 'Unpin fields',
          });
          if (!ok) return;
          await api.post(`/api/users/${user.id}/unlock-fields`);
          toast('Fields unpinned.', 'info');
          close(true);
          await openUser(id, onChanged);
        }

        if (event.target.closest('[data-act=delete]')) {
          const ok = await confirmDialog({
            title: `Delete ${user.display_name || user.username}?`,
            message: 'This removes the person from the portal.',
            detail: user.assignments.length
              ? `They have ${user.assignments.length} assignment record(s). Consider setting the status to "Left the organisation" instead — that keeps the history readable.`
              : 'They have no assignment history.',
            confirmLabel: 'Delete user',
            danger: true,
          });
          if (!ok) return;
          try {
            await api.del(`/api/users/${user.id}`);
            toast('User deleted.', 'info');
            close(true);
          } catch (err) {
            // The API refuses when history exists; offer the forced path once.
            if (err.status === 409 && err.message.includes('force=true')) {
              const force = await confirmDialog({
                title: 'Delete the history too?',
                message: err.message,
                confirmLabel: 'Delete user and history',
                danger: true,
              });
              if (!force) return;
              await api.del(`/api/users/${user.id}?force=true`);
              toast('User and assignment history deleted.', 'info');
              close(true);
            } else {
              toast(err.message, 'error');
            }
          }
        }
      });
    },
  });

  if (changed && onChanged) onChanged();
  return changed;
}

function detail(label, value, mono = false) {
  return `
    <div class="detail-item">
      <div class="k">${esc(label)}</div>
      <div class="v ${mono ? 'mono' : ''} ${value ? '' : 'empty-v'}">${value ? esc(value) : '—'}</div>
    </div>`;
}
