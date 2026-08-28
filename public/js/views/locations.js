import { $, esc, val, relTime, toast, modal, confirmDialog, formData } from '../util.js';
import { api } from '../api.js';
import { store } from '../store.js';

export default {
  async render(root) {
    const locations = await api.locations();

    root.innerHTML = `
      <div class="view-head">
        <div>
          <h1>Locations</h1>
          <div class="sub">Each site has its own Active Directory settings. Users and assets always belong to exactly one location.</div>
        </div>
        <div class="actions">
          ${store.isAdmin ? '<button class="btn btn-primary" data-act="add">＋ Add location</button>' : ''}
        </div>
      </div>

      <div class="grid-3">
        ${locations.map((l) => `
          <div class="card">
            <div class="card-head">
              <div>
                <h2>${esc(l.name)}</h2>
                <div class="small muted">${esc(l.code)}${l.description ? ` · ${esc(l.description)}` : ''}</div>
              </div>
              <div class="actions">
                ${l.active ? '' : '<span class="badge warn">Inactive</span>'}
              </div>
            </div>
            <div class="card-body">
              <div class="detail-grid" style="gap:10px 16px">
                <div class="detail-item"><div class="k">Users</div><div class="v">${l.user_count}</div></div>
                <div class="detail-item"><div class="k">Assets</div><div class="v">${l.asset_count}</div></div>
                <div class="detail-item"><div class="k">AD sync</div>
                  <div class="v">${l.sync_enabled
                    ? '<span class="badge ok"><span class="dot"></span>Enabled</span>'
                    : '<span class="badge">Off</span>'}</div></div>
                <div class="detail-item"><div class="k">Last sync</div>
                  <div class="v small">${l.last_sync ? esc(relTime(l.last_sync)) : '<span class="faint">Never</span>'}</div></div>
              </div>

              <div style="height:12px"></div>
              <div class="detail-grid" style="gap:10px 16px">
                <div class="detail-item"><div class="k">Domain</div><div class="v small mono">${val(l.ad_domain)}</div></div>
                <div class="detail-item"><div class="k">Domain controller</div><div class="v small mono">${val(l.ad_server)}</div></div>
                <div class="detail-item span-2"><div class="k">User OU</div><div class="v small mono trunc" title="${esc(l.ad_user_ou || '')}">${val(l.ad_user_ou)}</div></div>
                <div class="detail-item span-2"><div class="k">Computer OU</div><div class="v small mono trunc" title="${esc(l.ad_computer_ou || '')}">${val(l.ad_computer_ou)}</div></div>
                <div class="detail-item"><div class="k">Bind account</div>
                  <div class="v small">${l.ad_username
                    ? `${esc(l.ad_username)} ${l.has_ad_credentials ? '<span class="badge ok">password stored</span>' : '<span class="badge warn">no password</span>'}`
                    : '<span class="faint">Runs as the portal service account</span>'}</div></div>
              </div>

              <div class="row" style="margin-top:14px">
                <button class="btn btn-sm" data-scope="${l.id}">Filter portal to this site</button>
                ${store.isAdmin ? `<button class="btn btn-sm" data-edit="${l.id}">Edit</button>` : ''}
                ${store.isAdmin ? `<button class="btn btn-sm btn-danger" data-delete="${l.id}">Delete</button>` : ''}
              </div>
            </div>
          </div>`).join('')}
      </div>`;

    root.addEventListener('click', async (event) => {
      const scope = event.target.closest('[data-scope]');
      if (scope) { store.setScope(scope.dataset.scope); location.hash = '#/dashboard'; return; }

      if (event.target.closest('[data-act=add]')) {
        if (await locationDialog(null)) reload();
        return;
      }

      const edit = event.target.closest('[data-edit]');
      if (edit) {
        const location = locations.find((l) => l.id === Number(edit.dataset.edit));
        if (await locationDialog(location)) reload();
        return;
      }

      const del = event.target.closest('[data-delete]');
      if (del) {
        const location = locations.find((l) => l.id === Number(del.dataset.delete));
        const ok = await confirmDialog({
          title: `Delete ${location.name}?`,
          message: 'The location is removed from the portal.',
          detail: (location.user_count || location.asset_count)
            ? `It still holds ${location.user_count} user(s) and ${location.asset_count} asset(s) — the portal will refuse until those are moved. Marking it inactive is usually what you want.`
            : 'It holds no users or assets.',
          confirmLabel: 'Delete location',
          danger: true,
        });
        if (!ok) return;
        try {
          await api.del(`/api/locations/${location.id}`);
          toast('Location deleted.', 'info');
          reload();
        } catch (err) {
          toast(err.message, 'error');
        }
      }
    });
  },
};

function reload() {
  window.dispatchEvent(new CustomEvent('portal:locations-changed'));
  window.dispatchEvent(new CustomEvent('portal:refresh'));
}

async function locationDialog(existing) {
  const isEdit = !!existing;
  const l = existing || { sync_enabled: false, active: true };

  const saved = await modal({
    title: isEdit ? `Edit ${l.name}` : 'Add a location',
    subtitle: 'Point this site at its own domain controller so the portal can read its users and computers from AD.',
    wide: true,
    body: `
      <div class="inline-error" data-error hidden></div>
      <div class="form-grid">
        <div class="fieldset-title">Site</div>
        <div class="field required"><label>Short code</label>
          <input name="code" value="${esc(l.code || '')}" placeholder="HQ, BR1, BR2" maxlength="12">
          <span class="help">Shown in tables to keep them compact.</span></div>
        <div class="field required"><label>Name</label>
          <input name="name" value="${esc(l.name || '')}" placeholder="Head Office"></div>
        <div class="field span-2"><label>Description</label>
          <input name="description" value="${esc(l.description || '')}"></div>

        <div class="fieldset-title">Active Directory</div>
        <div class="field"><label>Domain</label>
          <input name="ad_domain" value="${esc(l.ad_domain || '')}" placeholder="branch1.corp.local"></div>
        <div class="field"><label>Domain controller</label>
          <input name="ad_server" value="${esc(l.ad_server || '')}" placeholder="dc01.branch1.corp.local">
          <span class="help">Preferred over the domain name when both are set.</span></div>
        <div class="field span-2"><label>User search base (OU)</label>
          <input name="ad_user_ou" value="${esc(l.ad_user_ou || '')}" placeholder="OU=Staff,DC=branch1,DC=corp,DC=local">
          <span class="help">Leave blank to search the whole domain.</span></div>
        <div class="field span-2"><label>Computer search base (OU)</label>
          <input name="ad_computer_ou" value="${esc(l.ad_computer_ou || '')}" placeholder="OU=Workstations,DC=branch1,DC=corp,DC=local"></div>

        <div class="field"><label>Bind username</label>
          <input name="ad_username" value="${esc(l.ad_username || '')}" placeholder="CORP\\svc-inventory" autocomplete="off">
          <span class="help">Leave blank to query as the account running the portal.</span></div>
        <div class="field"><label>Bind password</label>
          <input name="ad_password" type="password" autocomplete="new-password"
                 placeholder="${l.has_ad_credentials ? 'Stored — leave blank to keep' : 'Optional'}">
          <span class="help">${l.has_ad_credentials ? 'Type "-" to remove the stored password.' : 'Encrypted at rest.'}</span></div>

        <div class="field span-2">
          <label class="check"><input type="checkbox" name="sync_enabled" ${l.sync_enabled ? 'checked' : ''}>
            <span>Allow this site to be synchronised from Active Directory</span></label>
          <label class="check"><input type="checkbox" name="active" ${l.active !== false ? 'checked' : ''}>
            <span>Active — show this location in filters and drop-downs</span></label>
        </div>
      </div>`,
    footer: `
      <button class="btn" data-act="cancel" type="button">Cancel</button>
      <button class="btn btn-primary" data-act="save" type="button">${isEdit ? 'Save changes' : 'Add location'}</button>`,
    onMount(root, close) {
      root.querySelector('[data-act=cancel]').addEventListener('click', () => close(false));
      root.querySelector('[data-act=save]').addEventListener('click', async (event) => {
        const errorBox = root.querySelector('[data-error]');
        const payload = formData(root);
        // Blank means "leave the stored password alone" - never send an empty value.
        if (!payload.ad_password) delete payload.ad_password;
        event.target.disabled = true;
        try {
          if (isEdit) await api.put(`/api/locations/${l.id}`, payload);
          else await api.post('/api/locations', payload);
          toast(isEdit ? 'Location updated.' : `${payload.name} added.`);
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
