import { $, esc, val, fmtDateTime, relTime, toast, modal, confirmDialog, formData, initials } from '../util.js';
import { api } from '../api.js';
import { store } from '../store.js';

const ROLES = [
  ['viewer', 'Viewer', 'Can search and read everything, but change nothing.'],
  ['editor', 'Editor', 'Can add and edit users, computers and assignments.'],
  ['admin',  'Administrator', 'Everything, plus locations, sync and portal accounts.'],
];

export default {
  async render(root) {
    const accounts = await api.accounts();

    root.innerHTML = `
      <div class="view-head">
        <div>
          <h1>Portal accounts</h1>
          <div class="sub">Who may sign in to this portal. These are separate from the Active Directory accounts in the inventory.</div>
        </div>
        <div class="actions">
          <button class="btn btn-primary" data-act="add">＋ Add account</button>
        </div>
      </div>

      <div class="card">
        <div class="card-body flush">
          <div class="table-wrap">
            <table class="data">
              <thead><tr>
                <th>Account</th><th>Role</th><th>Email</th><th>Last sign-in</th><th>Created</th><th></th>
              </tr></thead>
              <tbody>
                ${accounts.map((a) => `
                  <tr>
                    <td>
                      <div class="row" style="gap:9px;flex-wrap:nowrap">
                        <span class="avatar">${esc(initials(a.full_name || a.username))}</span>
                        <span class="row-stack">
                          <span class="primary-cell">${esc(a.full_name || a.username)}</span>
                          <span class="sub-cell mono">${esc(a.username)}</span>
                        </span>
                      </div>
                    </td>
                    <td>
                      <span class="badge ${a.role === 'admin' ? 'accent' : (a.role === 'editor' ? 'info' : '')}">${esc(a.role)}</span>
                      ${a.active ? '' : '<span class="badge warn">Disabled</span>'}
                      ${a.must_change_pw ? '<span class="badge warn">Must change password</span>' : ''}
                    </td>
                    <td class="small">${val(a.email)}</td>
                    <td class="small">${a.last_login ? esc(relTime(a.last_login)) : '<span class="faint">Never</span>'}</td>
                    <td class="small faint">${esc(fmtDateTime(a.created_at))}</td>
                    <td class="actions">
                      <button class="btn btn-sm" data-edit="${a.id}">Edit</button>
                      ${a.id === store.user.id ? '' : `<button class="btn btn-sm btn-danger" data-delete="${a.id}">Delete</button>`}
                    </td>
                  </tr>`).join('')}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      <div class="card" style="margin-top:16px">
        <div class="card-head"><h2>What each role can do</h2></div>
        <div class="card-body">
          <div class="detail-grid">
            ${ROLES.map(([key, label, description]) => `
              <div class="detail-item">
                <div class="k">${esc(label)}</div>
                <div class="v small muted">${esc(description)}</div>
              </div>`).join('')}
          </div>
        </div>
      </div>`;

    root.addEventListener('click', async (event) => {
      if (event.target.closest('[data-act=add]')) {
        if (await accountDialog(null)) refresh();
        return;
      }

      const edit = event.target.closest('[data-edit]');
      if (edit) {
        const account = accounts.find((a) => a.id === Number(edit.dataset.edit));
        if (await accountDialog(account)) refresh();
        return;
      }

      const del = event.target.closest('[data-delete]');
      if (del) {
        const account = accounts.find((a) => a.id === Number(del.dataset.delete));
        const ok = await confirmDialog({
          title: `Delete ${account.username}?`,
          message: 'This account will no longer be able to sign in.',
          detail: 'Their entries in the activity log are kept.',
          confirmLabel: 'Delete account',
          danger: true,
        });
        if (!ok) return;
        try {
          await api.del(`/api/admin/accounts/${account.id}`);
          toast('Account deleted.', 'info');
          refresh();
        } catch (err) {
          toast(err.message, 'error');
        }
      }
    });
  },
};

function refresh() {
  window.dispatchEvent(new CustomEvent('portal:refresh'));
}

async function accountDialog(existing) {
  const isEdit = !!existing;
  const a = existing || { role: 'viewer', active: true };

  const saved = await modal({
    title: isEdit ? `Edit ${a.username}` : 'Add a portal account',
    subtitle: isEdit ? 'Leave the password blank to keep the current one.' : 'The person will be asked to choose a new password at first sign-in.',
    body: `
      <div class="inline-error" data-error hidden></div>
      <div class="form-grid">
        <div class="field required"><label>Username</label>
          <input name="username" value="${esc(a.username || '')}" ${isEdit ? 'disabled' : ''} autocomplete="off"></div>
        <div class="field"><label>Full name</label>
          <input name="full_name" value="${esc(a.full_name || '')}"></div>
        <div class="field"><label>Email</label>
          <input name="email" type="email" value="${esc(a.email || '')}"></div>
        <div class="field required"><label>Role</label>
          <select name="role">${ROLES.map(([key, label]) =>
            `<option value="${key}" ${a.role === key ? 'selected' : ''}>${label}</option>`).join('')}</select></div>
        <div class="field span-2"><label>${isEdit ? 'Reset password to' : 'Temporary password'}</label>
          <input name="password" type="password" autocomplete="new-password"
                 placeholder="${isEdit ? 'Leave blank to keep the current password' : 'At least 8 characters'}">
        </div>
        ${isEdit ? `
        <div class="field span-2">
          <label class="check"><input type="checkbox" name="active" ${a.active ? 'checked' : ''}>
            <span>Account is enabled</span></label>
        </div>` : ''}
      </div>`,
    footer: `
      <button class="btn" data-act="cancel" type="button">Cancel</button>
      <button class="btn btn-primary" data-act="save" type="button">${isEdit ? 'Save changes' : 'Create account'}</button>`,
    onMount(root, close) {
      root.querySelector('[data-act=cancel]').addEventListener('click', () => close(false));
      root.querySelector('[data-act=save]').addEventListener('click', async (event) => {
        const errorBox = root.querySelector('[data-error]');
        const payload = formData(root);
        if (!payload.password) delete payload.password;
        event.target.disabled = true;
        try {
          if (isEdit) await api.put(`/api/admin/accounts/${a.id}`, payload);
          else await api.post('/api/admin/accounts', payload);
          toast(isEdit ? 'Account updated.' : `Account ${payload.username} created.`);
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
