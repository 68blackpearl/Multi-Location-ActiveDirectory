// Asset groups and custom fields - the two ways of organising assets that
// no scan can work out for itself.

import {
  $, $$, esc, val, relTime, toast, modal, confirmDialog, titleCase, assetGlyph, formData,
} from '../util.js';
import { api } from '../api.js';
import { store } from '../store.js';

/* ============================================================ groups === */

export const groups = {
  async render(root, route) {
    if (route.params[0]) return renderGroup(root, route.params[0]);

    const list = await api.get('/api/organise/groups');

    root.innerHTML = `
      <div class="view-head">
        <div>
          <h1>Asset groups</h1>
          <div class="sub">Collections of machines you can filter, deploy to, and act on together.</div>
        </div>
        <div class="actions">
          ${store.canEdit ? '<button class="btn btn-primary" data-act="add">＋ New group</button>' : ''}
        </div>
      </div>

      <div class="inline-note" style="margin-bottom:16px">
        A <b>manual</b> group holds whichever machines you put in it. A <b>rule</b> group fills itself from
        conditions — every printer, everything in Finance — and stays correct on its own as machines change.
      </div>

      ${list.length ? `
        <div class="grid-3">
          ${list.map((g) => `
            <div class="card">
              <div class="card-head">
                <div>
                  <h2>${esc(g.name)}</h2>
                  <div class="small muted">${g.kind === 'rule' ? 'Rule group' : 'Manual group'}</div>
                </div>
                <div class="actions"><span class="badge accent">${g.member_count}</span></div>
              </div>
              <div class="card-body">
                <p class="small muted" style="margin:0 0 12px;min-height:34px">${esc(g.description || '')}</p>
                ${g.kind === 'rule' && g.rule ? `<div class="row" style="gap:6px;margin-bottom:12px">
                  ${Object.entries(g.rule).map(([k, v]) => `<span class="badge">${esc(titleCase(k))}: ${esc(v)}</span>`).join('')}
                </div>` : ''}
                <div class="row">
                  <a class="btn btn-sm btn-primary" href="#/groups/${g.id}">Open</a>
                  <a class="btn btn-sm" href="#/assets?group_id=${g.id}">In assets</a>
                  ${store.canEdit ? `<button class="btn btn-sm btn-danger" data-del="${g.id}">Delete</button>` : ''}
                </div>
              </div>
            </div>`).join('')}
        </div>`
      : `<div class="card"><div class="empty">
           <h3>No groups yet</h3>
           <p>Group the machines you keep coming back to — a department's laptops, the servers you patch together.</p>
           ${store.canEdit ? '<button class="btn btn-primary" data-act="add">＋ Create a group</button>' : ''}
         </div></div>`}`;

    root.addEventListener('click', async (event) => {
      if (event.target.closest('[data-act=add]')) { if (await groupDialog(null)) reload(); return; }
      const del = event.target.closest('[data-del]');
      if (del) {
        const group = list.find((g) => g.id === Number(del.dataset.del));
        const ok = await confirmDialog({
          title: `Delete "${group.name}"?`,
          message: 'The group is removed.',
          detail: 'The machines in it are not touched.',
          confirmLabel: 'Delete group', danger: true,
        });
        if (!ok) return;
        await api.del(`/api/organise/groups/${group.id}`);
        toast('Group deleted.', 'info');
        reload();
      }
    });
  },
};

async function renderGroup(root, id) {
  const group = await api.get(`/api/organise/groups/${id}`);

  root.innerHTML = `
    <div class="view-head">
      <div>
        <h1>${esc(group.name)}</h1>
        <div class="sub">${group.kind === 'rule' ? 'Fills itself from a rule' : 'Manual group'} · ${group.members.length} member(s)
          ${group.description ? ` · ${esc(group.description)}` : ''}</div>
      </div>
      <div class="actions">
        <a class="btn" href="#/groups">← Groups</a>
        <a class="btn" href="#/assets?group_id=${group.id}">Show in assets</a>
        ${store.canEdit && group.kind === 'manual' ? '<button class="btn btn-primary" data-act="members">Add or remove machines</button>' : ''}
      </div>
    </div>

    <div class="card">
      <div class="card-body flush">
        ${group.members.length ? `
        <div class="table-wrap"><table class="data">
          <thead><tr><th>Machine</th><th>Type</th><th>Department</th><th>OS</th><th>Location</th><th>Status</th></tr></thead>
          <tbody>
            ${group.members.map((m) => `
              <tr class="clickable" data-go="${m.id}">
                <td class="primary-cell">${assetGlyph(m.asset_type)} ${esc(m.name)}</td>
                <td>${esc(titleCase(m.asset_type))}</td>
                <td>${val(m.department)}</td>
                <td class="trunc">${val(m.os)}</td>
                <td><span class="pill-loc">${esc(m.location_code)}</span></td>
                <td>${esc(titleCase(m.status))}</td>
              </tr>`).join('')}
          </tbody>
        </table></div>`
        : `<div class="empty"><h3>No machines in this group</h3>
             <p>${group.kind === 'rule'
               ? 'Nothing matches the rule at the moment.'
               : 'Add some machines to get started.'}</p></div>`}
      </div>
    </div>`;

  root.addEventListener('click', async (event) => {
    const row = event.target.closest('[data-go]');
    if (row) { location.hash = `#/asset/${row.dataset.go}`; return; }
    if (event.target.closest('[data-act=members]')) {
      if (await membersDialog(group)) reload();
    }
  });
}

async function groupDialog(existing) {
  const isEdit = !!existing;
  const facets = await api.get('/api/assets/facets');
  const locations = store.locations;

  const saved = await modal({
    title: isEdit ? `Edit ${existing.name}` : 'New asset group',
    body: `
      <div class="inline-error" data-error hidden></div>
      <div class="form-grid">
        <div class="field required span-2"><label>Name</label>
          <input name="name" value="${esc(existing ? existing.name : '')}" placeholder="Finance laptops"></div>
        <div class="field span-2"><label>Description</label>
          <input name="description" value="${esc(existing ? existing.description || '' : '')}"></div>
        ${isEdit ? '' : `
          <div class="field span-2"><label>How it fills</label>
            <select name="kind">
              <option value="manual">Manual — I choose the machines</option>
              <option value="rule">Rule — machines matching conditions, kept up to date</option>
            </select></div>`}
      </div>
      <div data-rule ${isEdit && existing.kind === 'rule' ? '' : 'hidden'}>
        <div class="sub-section"><h3>Conditions</h3>
          <p class="small muted" style="margin:0 0 10px">A machine joins when it matches every condition you set.</p>
          <div class="form-grid">
            <div class="field"><label>Asset type</label>
              <select name="rule_asset_type"><option value="">Any</option>
                ${facets.assetTypes.map((t) => `<option value="${t}">${esc(titleCase(t))}</option>`).join('')}</select></div>
            <div class="field"><label>Department</label>
              <select name="rule_department"><option value="">Any</option>
                ${facets.departments.map((d) => `<option>${esc(d)}</option>`).join('')}</select></div>
            <div class="field"><label>Location</label>
              <select name="rule_location_id"><option value="">Any</option>
                ${locations.map((l) => `<option value="${l.id}">${esc(l.name)}</option>`).join('')}</select></div>
            <div class="field"><label>Operating system</label>
              <select name="rule_os"><option value="">Any</option>
                ${facets.operatingSystems.map((o) => `<option>${esc(o)}</option>`).join('')}</select></div>
            <div class="field"><label>Manufacturer</label>
              <select name="rule_manufacturer"><option value="">Any</option>
                ${facets.manufacturers.map((m) => `<option>${esc(m)}</option>`).join('')}</select></div>
            <div class="field"><label>Status</label>
              <select name="rule_status"><option value="">Any</option>
                ${facets.statuses.map((s) => `<option value="${s}">${esc(titleCase(s))}</option>`).join('')}</select></div>
          </div>
        </div>
      </div>`,
    footer: `<button class="btn" data-act="cancel" type="button">Cancel</button>
             <button class="btn btn-primary" data-act="save" type="button">${isEdit ? 'Save' : 'Create group'}</button>`,
    onMount(dialog, close) {
      const kind = dialog.querySelector('[name=kind]');
      if (kind) {
        kind.addEventListener('change', () => {
          dialog.querySelector('[data-rule]').hidden = kind.value !== 'rule';
        });
      }
      dialog.querySelector('[data-act=cancel]').addEventListener('click', () => close(false));
      dialog.querySelector('[data-act=save]').addEventListener('click', async (event) => {
        const box = dialog.querySelector('[data-error]');
        const payload = {
          name: dialog.querySelector('[name=name]').value.trim(),
          description: dialog.querySelector('[name=description]').value.trim(),
          kind: kind ? kind.value : existing.kind,
        };
        if (payload.kind === 'rule') {
          payload.rule = {};
          for (const field of $$('[name^=rule_]', dialog)) {
            if (field.value) payload.rule[field.name.replace('rule_', '')] = field.value;
          }
        }
        if (!payload.name) { box.hidden = false; box.textContent = 'Give the group a name.'; return; }
        event.target.disabled = true;
        try {
          if (isEdit) await api.put(`/api/organise/groups/${existing.id}`, payload);
          else await api.post('/api/organise/groups', payload);
          toast(isEdit ? 'Group updated.' : `Group "${payload.name}" created.`);
          close(true);
        } catch (err) {
          box.hidden = false; box.textContent = err.message;
          event.target.disabled = false;
        }
      });
    },
  });
  return saved === true;
}

async function membersDialog(group) {
  const assets = (await api.assets('?limit=500')).rows;
  const inGroup = new Set(group.members.map((m) => m.id));

  const saved = await modal({
    title: `Machines in ${group.name}`,
    wide: true,
    body: `
      <div class="row" style="margin-bottom:8px">
        <input class="m-filter" placeholder="Filter machines…" style="max-width:300px">
        <span class="spacer" style="flex:1"></span>
        <span class="small muted" data-count></span>
      </div>
      <div class="table-wrap" style="max-height:420px;overflow-y:auto">
        <table class="data">
          <thead><tr><th style="width:34px"></th><th>Machine</th><th>Type</th><th>Department</th><th>Location</th></tr></thead>
          <tbody>
            ${assets.map((a) => `
              <tr data-row="${esc((a.name + ' ' + (a.department || '')).toLowerCase())}">
                <td><input type="checkbox" data-asset="${a.id}" ${inGroup.has(a.id) ? 'checked' : ''}></td>
                <td class="primary-cell">${assetGlyph(a.asset_type)} ${esc(a.name)}</td>
                <td class="small">${esc(titleCase(a.asset_type))}</td>
                <td class="small">${val(a.department)}</td>
                <td><span class="pill-loc">${esc(a.location_code)}</span></td>
              </tr>`).join('')}
          </tbody>
        </table>
      </div>`,
    footer: `<button class="btn" data-act="cancel" type="button">Cancel</button>
             <button class="btn btn-primary" data-act="save" type="button">Save membership</button>`,
    onMount(dialog, close) {
      const counter = dialog.querySelector('[data-count]');
      const sync = () => {
        const n = $$('[data-asset]', dialog).filter((b) => b.checked).length;
        counter.textContent = `${n} selected`;
      };
      dialog.addEventListener('change', (e) => { if (e.target.matches('[data-asset]')) sync(); });
      dialog.querySelector('.m-filter').addEventListener('input', (e) => {
        const term = e.target.value.trim().toLowerCase();
        for (const tr of $$('[data-row]', dialog)) tr.hidden = term !== '' && !tr.dataset.row.includes(term);
      });
      sync();

      dialog.querySelector('[data-act=cancel]').addEventListener('click', () => close(false));
      dialog.querySelector('[data-act=save]').addEventListener('click', async (event) => {
        event.target.disabled = true;
        const add = [];
        const remove = [];
        for (const box of $$('[data-asset]', dialog)) {
          const id = Number(box.dataset.asset);
          if (box.checked && !inGroup.has(id)) add.push(id);
          if (!box.checked && inGroup.has(id)) remove.push(id);
        }
        try {
          await api.post(`/api/organise/groups/${group.id}/members`, { add, remove });
          toast('Membership updated.');
          close(true);
        } catch (err) {
          toast(err.message, 'error');
          event.target.disabled = false;
        }
      });
    },
  });
  return saved === true;
}

/* ====================================================== custom fields == */

export const fields = {
  async render(root) {
    const list = await api.get('/api/organise/fields');

    root.innerHTML = `
      <div class="view-head">
        <div>
          <h1>Custom fields</h1>
          <div class="sub">Your own fields on every asset — for the things no scan can discover.</div>
        </div>
        <div class="actions">
          ${store.isAdmin ? '<button class="btn btn-primary" data-act="add">＋ New field</button>' : ''}
        </div>
      </div>

      <div class="inline-note" style="margin-bottom:16px">
        Values in these fields belong to the portal. A network scan or directory sync never writes to them,
        so purchase orders, cost centres and lease dates stay exactly as you typed them.
      </div>

      <div class="card">
        <div class="card-body flush">
          ${list.length ? `
          <div class="table-wrap"><table class="data">
            <thead><tr><th>Field</th><th>Key</th><th>Type</th><th>Options</th><th class="num">In use</th><th>State</th><th></th></tr></thead>
            <tbody>
              ${list.map((f) => `
                <tr>
                  <td>
                    <div class="row-stack">
                      <span class="primary-cell">${esc(f.label)}</span>
                      <span class="sub-cell">${esc(f.help_text || '')}</span>
                    </div>
                  </td>
                  <td class="mono small">${esc(f.key)}</td>
                  <td><span class="badge">${esc(titleCase(f.field_type))}</span></td>
                  <td class="small trunc">${f.options.length ? esc(f.options.join(', ')) : '<span class="faint">—</span>'}</td>
                  <td class="num">${f.filled}</td>
                  <td>${f.active ? '<span class="badge ok">Active</span>' : '<span class="badge">Off</span>'}</td>
                  <td class="actions">
                    ${store.isAdmin ? `<button class="btn btn-sm" data-edit="${f.id}">Edit</button>` : ''}
                    ${store.isAdmin ? `<button class="btn btn-sm btn-danger" data-del="${f.id}">Delete</button>` : ''}
                  </td>
                </tr>`).join('')}
            </tbody>
          </table></div>`
          : `<div class="empty">
               <h3>No custom fields yet</h3>
               <p>Add fields for whatever your organisation tracks — cost centre, purchase order, supplier, lease end date.</p>
               ${store.isAdmin ? '<button class="btn btn-primary" data-act="add">＋ Create a field</button>' : ''}
             </div>`}
        </div>
      </div>`;

    root.addEventListener('click', async (event) => {
      if (event.target.closest('[data-act=add]')) { if (await fieldDialog(null)) reload(); return; }

      const edit = event.target.closest('[data-edit]');
      if (edit) {
        const field = list.find((f) => f.id === Number(edit.dataset.edit));
        if (await fieldDialog(field)) reload();
        return;
      }

      const del = event.target.closest('[data-del]');
      if (del) {
        const field = list.find((f) => f.id === Number(del.dataset.del));
        const ok = await confirmDialog({
          title: `Delete "${field.label}"?`,
          message: field.filled
            ? `${field.filled} asset(s) hold a value in this field. Deleting it discards those values.`
            : 'No asset holds a value in this field.',
          detail: field.filled ? 'Switching the field off keeps the values and just hides it.' : undefined,
          confirmLabel: 'Delete field', danger: true,
        });
        if (!ok) return;
        try {
          await api.del(`/api/organise/fields/${field.id}${field.filled ? '?force=true' : ''}`);
          toast('Field deleted.', 'info');
          reload();
        } catch (err) { toast(err.message, 'error', 9000); }
      }
    });
  },
};

async function fieldDialog(existing) {
  const isEdit = !!existing;
  const types = [
    ['text', 'Text'], ['textarea', 'Long text'], ['number', 'Number'],
    ['date', 'Date'], ['select', 'Drop-down list'], ['boolean', 'Yes / No'],
  ];

  const saved = await modal({
    title: isEdit ? `Edit ${existing.label}` : 'New custom field',
    body: `
      <div class="inline-error" data-error hidden></div>
      <div class="form-grid">
        <div class="field required"><label>Label</label>
          <input name="label" value="${esc(existing ? existing.label : '')}" placeholder="Cost centre"></div>
        <div class="field"><label>Type</label>
          <select name="field_type" ${isEdit ? 'disabled' : ''}>
            ${types.map(([v, l]) => `<option value="${v}" ${existing && existing.field_type === v ? 'selected' : ''}>${l}</option>`).join('')}
          </select>
          ${isEdit ? '<span class="help">The type cannot change once values exist.</span>' : ''}</div>
        <div class="field span-2" data-options ${existing && existing.field_type === 'select' ? '' : 'hidden'}>
          <label>Options, one per line</label>
          <textarea name="options" rows="4">${esc(existing ? (existing.options || []).join('\n') : '')}</textarea></div>
        <div class="field span-2"><label>Help text</label>
          <input name="help_text" value="${esc(existing ? existing.help_text || '' : '')}"></div>
        <div class="field"><label>Sort order</label>
          <input name="sort_order" type="number" value="${existing ? existing.sort_order : 0}"></div>
        ${isEdit ? `<div class="field"><label>State</label>
          <label class="check"><input type="checkbox" name="active" ${existing.active ? 'checked' : ''}>
            <span>Show this field on assets</span></label></div>` : ''}
      </div>`,
    footer: `<button class="btn" data-act="cancel" type="button">Cancel</button>
             <button class="btn btn-primary" data-act="save" type="button">${isEdit ? 'Save' : 'Create field'}</button>`,
    onMount(dialog, close) {
      const type = dialog.querySelector('[name=field_type]');
      type.addEventListener('change', () => {
        dialog.querySelector('[data-options]').hidden = type.value !== 'select';
      });
      dialog.querySelector('[data-act=cancel]').addEventListener('click', () => close(false));
      dialog.querySelector('[data-act=save]').addEventListener('click', async (event) => {
        const box = dialog.querySelector('[data-error]');
        const payload = formData(dialog);
        payload.options = String(payload.options || '').split('\n').map((o) => o.trim()).filter(Boolean);
        if (!payload.label) { box.hidden = false; box.textContent = 'Give the field a label.'; return; }
        event.target.disabled = true;
        try {
          if (isEdit) await api.put(`/api/organise/fields/${existing.id}`, payload);
          else await api.post('/api/organise/fields', payload);
          toast(isEdit ? 'Field updated.' : `Field "${payload.label}" created.`);
          close(true);
        } catch (err) {
          box.hidden = false; box.textContent = err.message;
          event.target.disabled = false;
        }
      });
    },
  });
  return saved === true;
}

function reload() {
  window.dispatchEvent(new CustomEvent('portal:refresh'));
}
