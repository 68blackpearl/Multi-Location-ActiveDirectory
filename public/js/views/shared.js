// Reusable pieces of UI: paginated tables, a searchable picker, and the
// add/edit/assign dialogs that several views open.

import { $, $$, el, esc, modal, confirmDialog, toast, formData, qs, todayISO, fmtDate, debounce } from '../util.js';
import { api } from '../api.js';
import { store } from '../store.js';

/* ------------------------------------------------------------ tables --- */

export function tableHead(columns, sort) {
  return `<tr>${columns.map((c) => {
    if (!c.sort) return `<th class="${c.cls || ''}">${esc(c.label)}</th>`;
    const active = sort.column === c.sort;
    const arrow = active ? (sort.dir === 'desc' ? '▼' : '▲') : '';
    return `<th class="sortable ${c.cls || ''}" data-sort="${c.sort}">${esc(c.label)}<span class="arrow">${arrow}</span></th>`;
  }).join('')}</tr>`;
}

export function pager(result, onPage) {
  const { page, pages, total, limit } = result;
  const from = total === 0 ? 0 : (page - 1) * limit + 1;
  const to = Math.min(page * limit, total);
  const node = el(`
    <div class="pager">
      <span class="info">${total === 0 ? 'No records' : `Showing <b>${from}–${to}</b> of <b>${total}</b>`}</span>
      <span class="spacer"></span>
      <button class="btn btn-sm" data-page="first" ${page <= 1 ? 'disabled' : ''}>&laquo; First</button>
      <button class="btn btn-sm" data-page="prev"  ${page <= 1 ? 'disabled' : ''}>Previous</button>
      <span class="info">Page ${page} of ${pages}</span>
      <button class="btn btn-sm" data-page="next"  ${page >= pages ? 'disabled' : ''}>Next</button>
      <button class="btn btn-sm" data-page="last"  ${page >= pages ? 'disabled' : ''}>Last &raquo;</button>
    </div>`);

  node.addEventListener('click', (event) => {
    const button = event.target.closest('[data-page]');
    if (!button || button.disabled) return;
    const targets = { first: 1, prev: page - 1, next: page + 1, last: pages };
    onPage(Math.min(Math.max(targets[button.dataset.page], 1), pages));
  });
  return node;
}

/** Wire up click-to-sort headers. */
export function bindSort(root, state, onChange) {
  for (const th of $$('th.sortable', root)) {
    th.addEventListener('click', () => {
      const column = th.dataset.sort;
      if (state.column === column) state.dir = state.dir === 'asc' ? 'desc' : 'asc';
      else { state.column = column; state.dir = 'asc'; }
      onChange();
    });
  }
}

/* ------------------------------------------------------------ picker --- */

/**
 * Type-ahead picker backed by the users or assets endpoint.
 * Writes the chosen id into the hidden input named `name`.
 */
export function pickerHtml({ name, label, placeholder, required = false, chosen = null }) {
  return `
    <div class="field ${required ? 'required' : ''}">
      <label>${esc(label)}</label>
      <div class="combo" data-picker="${esc(name)}">
        <input type="hidden" name="${esc(name)}" value="${chosen ? esc(chosen.id) : ''}">
        <div class="combo-chosen" ${chosen ? '' : 'hidden'}>
          <span class="c-label">${chosen ? esc(chosen.label) : ''}</span>
          <button type="button" class="btn btn-sm btn-ghost c-clear">Change</button>
        </div>
        <input class="combo-input" type="search" autocomplete="off"
               placeholder="${esc(placeholder)}" ${chosen ? 'hidden' : ''}>
        <div class="combo-list" hidden></div>
      </div>
    </div>`;
}

export function mountPicker(root, name, { kind, locationId = null, exclude = null, anyType = false }) {
  const wrap = $(`[data-picker="${name}"]`, root);
  if (!wrap) return;

  const hidden = $('input[type=hidden]', wrap);
  const input = $('.combo-input', wrap);
  const list = $('.combo-list', wrap);
  const chosen = $('.combo-chosen', wrap);

  const setChosen = (item) => {
    hidden.value = item ? item.id : '';
    $('.c-label', chosen).textContent = item ? item.label : '';
    chosen.hidden = !item;
    input.hidden = !!item;
    list.hidden = true;
    if (!item) { input.value = ''; input.focus(); }
  };

  $('.c-clear', chosen).addEventListener('click', () => setChosen(null));

  const search = debounce(async () => {
    const term = input.value.trim();
    list.hidden = false;
    list.innerHTML = '<div class="combo-note">Searching…</div>';
    try {
      const query = qs({
        q: term, limit: 12, location_id: locationId || undefined,
        // Assigning a machine to a person only makes sense for endpoints;
        // linking two assets together can involve anything.
        category: kind === 'asset' && !anyType ? 'endpoints' : undefined,
      });
      const result = kind === 'user' ? await api.users(query) : await api.assets(query);
      const items = result.rows
        .filter((r) => !exclude || Number(r.id) !== Number(exclude))
        .map((r) => kind === 'user'
          ? { id: r.id, label: r.display_name || r.username, sub: `${r.username} · ${r.department || 'No department'} · ${r.location_name}` }
          : { id: r.id, label: r.name, sub: `${r.location_name}${r.assigned_to ? ` · currently ${r.assigned_to}` : ' · unassigned'}` });

      if (!items.length) {
        list.innerHTML = `<div class="combo-note">Nothing matched “${esc(term)}”.</div>`;
        return;
      }
      list.innerHTML = items.map((i) => `
        <button type="button" class="combo-opt" data-id="${i.id}" data-label="${esc(i.label)}">
          <span class="o-main">${esc(i.label)}</span>
          <span class="o-sub">${esc(i.sub)}</span>
        </button>`).join('');
    } catch (err) {
      list.innerHTML = `<div class="combo-note">${esc(err.message)}</div>`;
    }
  }, 220);

  input.addEventListener('input', search);
  input.addEventListener('focus', search);

  list.addEventListener('click', (event) => {
    const option = event.target.closest('.combo-opt');
    if (option) setChosen({ id: option.dataset.id, label: option.dataset.label });
  });

  document.addEventListener('mousedown', (event) => {
    if (!wrap.contains(event.target)) list.hidden = true;
  });
}

/* -------------------------------------------------------- user dialog --- */

const USER_STATUSES = [['active', 'Active'], ['disabled', 'Disabled'], ['left', 'Left the organisation']];

export async function userDialog(existing) {
  const isEdit = !!existing;
  const u = existing || { location_id: store.defaultLocationId(), status: 'active' };

  const saved = await modal({
    title: isEdit ? `Edit ${u.display_name || u.username}` : 'Add a user',
    subtitle: isEdit && u.source === 'ad'
      ? 'This record comes from Active Directory. Fields you change here are pinned and will survive the next sync.'
      : 'Records added here are maintained by hand and are never overwritten by a sync.',
    wide: true,
    body: `
      <div class="inline-error" data-error hidden></div>
      <div class="form-grid">
        <div class="fieldset-title">Identity</div>
        <div class="field required"><label>Username (sAMAccountName)</label>
          <input name="username" value="${esc(u.username || '')}" ${isEdit && u.source === 'ad' ? '' : ''}></div>
        <div class="field required"><label>Location</label>
          <select name="location_id">${store.locationOptions(u.location_id)}</select></div>
        <div class="field"><label>First name</label><input name="first_name" value="${esc(u.first_name || '')}"></div>
        <div class="field"><label>Last name</label><input name="last_name" value="${esc(u.last_name || '')}"></div>
        <div class="field span-2"><label>Display name</label>
          <input name="display_name" value="${esc(u.display_name || '')}" placeholder="Left blank, this is built from the first and last name">
        </div>
        <div class="field"><label>Employee ID</label><input name="employee_id" value="${esc(u.employee_id || '')}"></div>
        <div class="field"><label>Status</label>
          <select name="status">${USER_STATUSES.map(([v, l]) =>
            `<option value="${v}" ${u.status === v ? 'selected' : ''}>${l}</option>`).join('')}</select></div>

        <div class="fieldset-title">Organisation</div>
        <div class="field"><label>Job title</label><input name="title" value="${esc(u.title || '')}"></div>
        <div class="field"><label>Department</label><input name="department" value="${esc(u.department || '')}" list="dept-list"></div>
        <div class="field"><label>Office</label><input name="office" value="${esc(u.office || '')}"></div>
        <div class="field"><label>Manager</label><input name="manager" value="${esc(u.manager || '')}"></div>

        <div class="fieldset-title">Contact</div>
        <div class="field"><label>Email</label><input name="email" type="email" value="${esc(u.email || '')}"></div>
        <div class="field"><label>Phone</label><input name="phone" value="${esc(u.phone || '')}"></div>
        <div class="field span-2"><label>User principal name</label><input name="upn" value="${esc(u.upn || '')}"></div>

        <div class="field span-2"><label>Notes</label><textarea name="notes">${esc(u.notes || '')}</textarea></div>
      </div>
      <datalist id="dept-list"></datalist>`,
    footer: `
      <button class="btn" data-act="cancel" type="button">Cancel</button>
      <button class="btn btn-primary" data-act="save" type="button">${isEdit ? 'Save changes' : 'Add user'}</button>`,
    onMount(root, close) {
      fillDatalist(root, '#dept-list', () => api.get('/api/users/facets').then((f) => f.departments));
      root.querySelector('[data-act=cancel]').addEventListener('click', () => close(false));
      root.querySelector('[data-act=save]').addEventListener('click', async (event) => {
        const errorBox = root.querySelector('[data-error]');
        const payload = formData(root);
        event.target.disabled = true;
        try {
          if (isEdit) await api.put(`/api/users/${u.id}`, payload);
          else await api.post('/api/users', payload);
          toast(isEdit ? 'User updated.' : `${payload.display_name || payload.username} added.`);
          close(true);
        } catch (err) {
          errorBox.hidden = false;
          errorBox.textContent = err.message;
          event.target.disabled = false;
        }
      });
    },
  });
  return saved === true;
}

/* ------------------------------------------------------- asset dialog --- */

const ASSET_STATUSES = [
  ['active', 'Active'], ['spare', 'Spare / in stock'], ['in_repair', 'In repair'],
  ['retired', 'Retired'], ['lost', 'Lost or stolen'],
];

export const ASSET_TYPES = [
  ['windows', 'Windows computer'], ['server', 'Server'], ['linux', 'Linux'], ['mac', 'Mac'],
  ['vm', 'Virtual machine'], ['printer', 'Printer'], ['switch', 'Switch'], ['router', 'Router'],
  ['firewall', 'Firewall'], ['nas', 'NAS / storage'], ['ups', 'UPS'],
  ['access_point', 'Wireless access point'], ['ip_phone', 'IP phone'], ['camera', 'Camera'],
  ['mobile', 'Phone / tablet'], ['monitor', 'Monitor'], ['other', 'Other'], ['unknown', 'Unknown'],
];

const FORM_FACTORS = [
  ['', '—'], ['desktop', 'Desktop'], ['laptop', 'Laptop'], ['workstation', 'Workstation'],
  ['server', 'Server'], ['tablet', 'Tablet'], ['all_in_one', 'All-in-one'],
  ['thin_client', 'Thin client'], ['other', 'Other'],
];

export async function assetDialog(existing) {
  const isEdit = !!existing;
  const c = existing || {
    location_id: store.defaultLocationId(),
    status: 'active', asset_type: 'windows',
  };

  const saved = await modal({
    title: isEdit ? `Edit ${c.name}` : 'Add an asset',
    subtitle: isEdit && c.source !== 'manual'
      ? `This record comes from ${c.source === 'scan' ? 'a network scan' : 'Active Directory'}. Fields you change here are pinned and survive the next sync or scan.`
      : 'Purchase and warranty details live only in this portal - a scan will never overwrite them.',
    wide: true,
    body: `
      <div class="inline-error" data-error hidden></div>
      <div class="form-grid">
        <div class="fieldset-title">Identity</div>
        <div class="field required"><label>Asset name</label><input name="name" value="${esc(c.name || '')}"></div>
        <div class="field required"><label>Location</label>
          <select name="location_id">${store.locationOptions(c.location_id)}</select></div>
        <div class="field required"><label>Asset type</label>
          <select name="asset_type">${ASSET_TYPES.map(([v, l]) =>
            `<option value="${v}" ${c.asset_type === v ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
        <div class="field"><label>Form factor</label>
          <select name="form_factor">${FORM_FACTORS.map(([v, l]) =>
            `<option value="${v}" ${(c.form_factor || '') === v ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
        <div class="field"><label>DNS name</label><input name="dns_name" value="${esc(c.dns_name || '')}"></div>
        <div class="field"><label>Department</label><input name="department" value="${esc(c.department || '')}" list="cdept-list"></div>
        <div class="field"><label>Room / desk</label><input name="room" value="${esc(c.room || '')}"></div>
        <div class="field"><label>Domain</label><input name="domain" value="${esc(c.domain || '')}"></div>
        <div class="field span-2"><label>Description</label><input name="description" value="${esc(c.description || '')}"></div>

        <div class="fieldset-title">Hardware</div>
        <div class="field"><label>Manufacturer</label><input name="manufacturer" value="${esc(c.manufacturer || '')}"></div>
        <div class="field"><label>Model</label><input name="model" value="${esc(c.model || '')}"></div>
        <div class="field"><label>Serial number</label><input name="serial_number" value="${esc(c.serial_number || '')}"></div>
        <div class="field"><label>Asset tag</label><input name="asset_tag" value="${esc(c.asset_tag || '')}"></div>
        <div class="field"><label>Purchased on</label><input name="purchase_date" type="date" value="${esc((c.purchase_date || '').slice(0, 10))}"></div>
        <div class="field"><label>Warranty expires</label><input name="warranty_expiry" type="date" value="${esc((c.warranty_expiry || '').slice(0, 10))}"></div>

        <div class="fieldset-title">System &amp; network</div>
        <div class="field"><label>Operating system</label><input name="os" value="${esc(c.os || '')}"></div>
        <div class="field"><label>OS version</label><input name="os_version" value="${esc(c.os_version || '')}"></div>
        <div class="field"><label>IP address</label><input name="ip_address" value="${esc(c.ip_address || '')}"></div>
        <div class="field"><label>MAC address</label><input name="mac_address" value="${esc(c.mac_address || '')}"></div>
        <div class="field span-2"><label>Status</label>
          <select name="status">${ASSET_STATUSES.map(([v, l]) =>
            `<option value="${v}" ${c.status === v ? 'selected' : ''}>${l}</option>`).join('')}</select></div>

        <div class="field span-2"><label>Notes</label><textarea name="notes">${esc(c.notes || '')}</textarea></div>
      </div>
      <datalist id="cdept-list"></datalist>`,
    footer: `
      <button class="btn" data-act="cancel" type="button">Cancel</button>
      <button class="btn btn-primary" data-act="save" type="button">${isEdit ? 'Save changes' : 'Add asset'}</button>`,
    onMount(root, close) {
      fillDatalist(root, '#cdept-list', () => api.get('/api/assets/facets').then((f) => f.departments));
      root.querySelector('[data-act=cancel]').addEventListener('click', () => close(false));
      root.querySelector('[data-act=save]').addEventListener('click', async (event) => {
        const errorBox = root.querySelector('[data-error]');
        event.target.disabled = true;
        try {
          const payload = formData(root);
          if (isEdit) await api.put(`/api/assets/${c.id}`, payload);
          else await api.post('/api/assets', payload);
          toast(isEdit ? 'Asset updated.' : `${payload.name} added to the inventory.`);
          close(true);
        } catch (err) {
          errorBox.hidden = false;
          errorBox.textContent = err.message;
          event.target.disabled = false;
        }
      });
    },
  });
  return saved === true;
}

/* -------------------------------------------------- assignment dialog --- */

const ASSIGNMENT_TYPES = [
  ['primary', 'Primary device'], ['shared', 'Shared device'],
  ['temporary', 'Temporary'], ['loaner', 'Loaner'],
];

/**
 * Assign an asset to a user. Pass an asset to lock the machine, or a user
 * to lock the person; leave both out to choose each side freely.
 */
export async function assignDialog({ asset = null, user = null } = {}) {
  const holder = asset && asset.assigned_user_id
    ? { name: asset.assigned_to, since: asset.assigned_since }
    : null;

  const saved = await modal({
    title: asset ? `Assign ${asset.name}` : (user ? `Assign an asset to ${user.display_name || user.username}` : 'New assignment'),
    subtitle: 'The start date is when the person actually received the machine.',
    body: `
      <div class="inline-error" data-error hidden></div>
      ${holder ? `<div class="inline-note">Currently held by <b>${esc(holder.name)}</b> since ${esc(fmtDate(holder.since))}.
        Saving will close that assignment the day before this one starts, keeping the history intact.</div>` : ''}

      ${asset
        ? `<input type="hidden" name="asset_id" value="${asset.id}">
           <div class="field"><label>Asset</label><input value="${esc(asset.name)}" disabled></div>`
        : pickerHtml({ name: 'asset_id', label: 'Asset', placeholder: 'Search by name, serial or asset tag…', required: true })}

      ${user
        ? `<input type="hidden" name="user_id" value="${user.id}">
           <div class="field"><label>User</label><input value="${esc(user.display_name || user.username)}" disabled></div>`
        : pickerHtml({ name: 'user_id', label: 'User', placeholder: 'Search by name, username or email…', required: true })}

      <div class="form-grid">
        <div class="field required"><label>Start date</label>
          <input name="start_date" type="date" value="${todayISO()}"></div>
        <div class="field"><label>Assignment type</label>
          <select name="assignment_type">${ASSIGNMENT_TYPES.map(([v, l]) =>
            `<option value="${v}">${l}</option>`).join('')}</select></div>
        <div class="field span-2"><label>Reason</label>
          <input name="reason" placeholder="New starter, replacement, hardware fault…"></div>
        <div class="field span-2"><label>Notes</label><textarea name="notes"></textarea></div>
      </div>`,
    footer: `
      <button class="btn" data-act="cancel" type="button">Cancel</button>
      <button class="btn btn-primary" data-act="save" type="button">${holder ? 'Reassign' : 'Assign'}</button>`,
    onMount(root, close) {
      if (!asset) mountPicker(root, 'asset_id', { kind: 'asset', locationId: store.scope || null });
      if (!user) mountPicker(root, 'user_id', { kind: 'user', locationId: store.scope || null });

      root.querySelector('[data-act=cancel]').addEventListener('click', () => close(false));
      root.querySelector('[data-act=save]').addEventListener('click', async (event) => {
        const errorBox = root.querySelector('[data-error]');
        const payload = formData(root);
        const fail = (message) => { errorBox.hidden = false; errorBox.textContent = message; };

        if (!payload.asset_id) return fail('Choose an asset.');
        if (!payload.user_id) return fail('Choose a user.');

        payload.replace = !!holder;
        event.target.disabled = true;
        try {
          await api.post('/api/assignments', payload);
          toast(holder ? 'Asset reassigned.' : 'Assignment recorded.');
          close(true);
        } catch (err) {
          fail(err.message);
          event.target.disabled = false;
        }
      });
    },
  });
  return saved === true;
}

export async function endAssignmentDialog(assignment) {
  const saved = await modal({
    title: 'Release this asset',
    subtitle: `${assignment.asset_name} from ${assignment.display_name || assignment.username}`,
    body: `
      <div class="inline-error" data-error hidden></div>
      <div class="inline-note">The record stays in the history — it is closed, not deleted.</div>
      <div class="form-grid">
        <div class="field required"><label>End date</label>
          <input name="end_date" type="date" value="${todayISO()}" min="${esc(assignment.start_date)}"></div>
        <div class="field"><label>Reason</label>
          <input name="release_reason" placeholder="Left the company, hardware refresh, moved desk…"></div>
      </div>`,
    footer: `
      <button class="btn" data-act="cancel" type="button">Cancel</button>
      <button class="btn btn-primary" data-act="save" type="button">Release</button>`,
    onMount(root, close) {
      root.querySelector('[data-act=cancel]').addEventListener('click', () => close(false));
      root.querySelector('[data-act=save]').addEventListener('click', async (event) => {
        event.target.disabled = true;
        try {
          await api.post(`/api/assignments/${assignment.id}/end`, formData(root));
          toast('Asset released.');
          close(true);
        } catch (err) {
          const errorBox = root.querySelector('[data-error]');
          errorBox.hidden = false; errorBox.textContent = err.message;
          event.target.disabled = false;
        }
      });
    },
  });
  return saved === true;
}

export async function editAssignmentDialog(assignment) {
  const saved = await modal({
    title: 'Edit assignment record',
    subtitle: `${assignment.asset_name} · ${assignment.display_name || assignment.username}`,
    body: `
      <div class="inline-error" data-error hidden></div>
      <div class="form-grid">
        <div class="field required"><label>Start date</label>
          <input name="start_date" type="date" value="${esc(assignment.start_date || '')}"></div>
        <div class="field"><label>End date</label>
          <input name="end_date" type="date" value="${esc(assignment.end_date || '')}">
          <span class="help">Leave blank while the asset is still in use.</span></div>
        <div class="field"><label>Assignment type</label>
          <select name="assignment_type">${ASSIGNMENT_TYPES.map(([v, l]) =>
            `<option value="${v}" ${assignment.assignment_type === v ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
        <div class="field"><label>Reason</label>
          <input name="reason" value="${esc(assignment.reason || '')}"></div>
        <div class="field span-2"><label>Release reason</label>
          <input name="release_reason" value="${esc(assignment.release_reason || '')}"></div>
        <div class="field span-2"><label>Notes</label>
          <textarea name="notes">${esc(assignment.notes || '')}</textarea></div>
      </div>`,
    footer: `
      ${store.isAdmin ? '<button class="btn btn-danger left" data-act="delete" type="button">Delete record</button>' : ''}
      <button class="btn" data-act="cancel" type="button">Cancel</button>
      <button class="btn btn-primary" data-act="save" type="button">Save changes</button>`,
    onMount(root, close) {
      const errorBox = root.querySelector('[data-error]');
      root.querySelector('[data-act=cancel]').addEventListener('click', () => close(false));

      const del = root.querySelector('[data-act=delete]');
      if (del) del.addEventListener('click', async () => {
        const ok = await confirmDialog({
          title: 'Delete this history record?',
          message: `The period ${fmtDate(assignment.start_date)} → ${assignment.end_date ? fmtDate(assignment.end_date) : 'now'} will be erased permanently.`,
          detail: 'Only do this for records created in error. Releasing an asset keeps the history; deleting does not.',
          confirmLabel: 'Delete permanently',
          danger: true,
        });
        if (!ok) return;
        try {
          await api.del(`/api/assignments/${assignment.id}`);
          toast('History record deleted.', 'info');
          close(true);
        } catch (err) { errorBox.hidden = false; errorBox.textContent = err.message; }
      });

      root.querySelector('[data-act=save]').addEventListener('click', async (event) => {
        event.target.disabled = true;
        try {
          await api.put(`/api/assignments/${assignment.id}`, formData(root));
          toast('Assignment updated.');
          close(true);
        } catch (err) {
          errorBox.hidden = false; errorBox.textContent = err.message;
          event.target.disabled = false;
        }
      });
    },
  });
  return saved === true;
}

/* -------------------------------------------------------------- misc --- */

async function fillDatalist(root, selector, load) {
  try {
    const values = await load();
    const node = root.querySelector(selector);
    if (node) node.innerHTML = values.map((v) => `<option value="${esc(v)}">`).join('');
  } catch { /* suggestions are optional */ }
}

/** A compact assignment timeline used on both detail panels. */
export function timeline(rows, { perspective, assetName = '', onAction }) {
  if (!rows.length) {
    return { html: '<p class="muted" style="margin:0">No assignment history recorded yet.</p>', bind: () => {} };
  }

  const html = `<div class="timeline">${rows.map((r) => {
    const who = perspective === 'asset'
      ? `<button class="link-btn tl-title" data-go-user="${r.user_id}">${esc(r.display_name || r.username)}</button>`
      : `<button class="link-btn tl-title" data-go-asset="${r.asset_id}">${esc(r.asset_name)}</button>`;
    const meta = perspective === 'asset'
      ? [r.user_title, r.user_department, r.username].filter(Boolean).join(' · ')
      : [r.model, r.serial_number ? `S/N ${r.serial_number}` : null, r.asset_location].filter(Boolean).join(' · ');

    return `
      <div class="tl-item ${r.is_active ? 'current' : ''}">
        <div class="tl-head">
          ${who}
          ${r.is_active ? '<span class="badge ok">Current</span>' : ''}
          ${r.assignment_type && r.assignment_type !== 'primary'
            ? `<span class="badge">${esc(r.assignment_type)}</span>` : ''}
          <span class="tl-actions">
            ${store.canEdit && r.is_active ? `<button class="btn btn-sm" data-end="${r.id}">Release</button>` : ''}
            ${store.canEdit ? `<button class="btn btn-sm btn-ghost" data-edit="${r.id}">Edit</button>` : ''}
          </span>
        </div>
        <div class="tl-dates">
          ${esc(fmtDate(r.start_date))} → ${r.end_date ? esc(fmtDate(r.end_date)) : '<b>present</b>'}
          <span class="faint">· ${esc(r.days_held ?? 0)} day${Number(r.days_held) === 1 ? '' : 's'}</span>
        </div>
        ${meta ? `<div class="tl-meta">${esc(meta)}</div>` : ''}
        ${r.reason ? `<div class="tl-meta">Reason: ${esc(r.reason)}</div>` : ''}
        ${r.release_reason ? `<div class="tl-meta">Released: ${esc(r.release_reason)}</div>` : ''}
        ${r.notes ? `<div class="tl-meta">${esc(r.notes)}</div>` : ''}
      </div>`;
  }).join('')}</div>`;

  const bind = (root) => {
    root.addEventListener('click', async (event) => {
      const endBtn = event.target.closest('[data-end]');
      const editBtn = event.target.closest('[data-edit]');
      const goUser = event.target.closest('[data-go-user]');
      const goAsset = event.target.closest('[data-go-asset]');

      if (goUser) return onAction({ type: 'open-user', id: goUser.dataset.goUser });
      if (goAsset) return onAction({ type: 'open-asset', id: goAsset.dataset.goAsset });

      const id = (endBtn || editBtn) && Number((endBtn || editBtn).dataset.end || (endBtn || editBtn).dataset.edit);
      if (!id) return;
      const record = rows.find((r) => r.id === id);
      const enriched = { ...record, asset_name: record.asset_name || assetName };
      const changed = endBtn
        ? await endAssignmentDialog(enriched)
        : await editAssignmentDialog(enriched);
      if (changed) onAction({ type: 'changed' });
    });
  };

  return { html, bind };
}
