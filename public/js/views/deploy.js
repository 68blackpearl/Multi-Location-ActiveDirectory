import {
  $, $$, esc, val, fmtDateTime, relTime, fmtBytes, toast, modal, confirmDialog,
  statusBadge, emptyState, assetGlyph, debounce, formData,
} from '../util.js';
import { api } from '../api.js';
import { store } from '../store.js';

let pollTimer = null;

export default {
  async render(root) {
    stopPolling();

    const [packages, history, share] = await Promise.all([
      api.get('/api/deploy/packages'),
      api.get('/api/deploy?limit=15'),
      api.get('/api/deploy/share').catch(() => ({ path: null, enabled: false, reachable: false })),
    ]);

    root.innerHTML = `
      <div class="view-head">
        <div>
          <h1>Software deployment</h1>
          <div class="sub">Install packages on your machines, or remove software they already have.</div>
        </div>
        <div class="actions">
          ${store.isAdmin ? '<button class="btn" data-act="share">Package share…</button>' : ''}
          ${store.isAdmin && share.enabled && share.reachable ? '<button class="btn" data-act="browse">Add from share</button>' : ''}
          ${store.isAdmin ? '<button class="btn btn-primary" data-act="upload">＋ Upload a package</button>' : ''}
        </div>
      </div>

      ${share.path ? `
        <div class="${share.reachable ? 'inline-note' : 'inline-error'}" style="margin-bottom:16px">
          <b>Package share:</b> <span class="mono">${esc(share.path)}</span>
          ${share.reachable
            ? (share.enabled ? ' — reachable.' : ' — configured but switched off.')
            : ` — <b>not reachable.</b> ${esc(share.reason || '')}`}
        </div>` : ''}

      ${store.isAdmin ? `
        <div class="inline-note" style="margin-bottom:16px">
          <b>How this reaches your machines.</b> Deployment runs the installer over PowerShell remoting (WinRM, port 5985),
          as the account the portal runs under — which needs local administrator rights on the target.
          A machine without WinRM is reported as unreachable rather than silently skipped.
          Every job records the exact command and the exit code from each machine in the activity log.
        </div>`
        : '<div class="inline-note" style="margin-bottom:16px">Deploying software needs the administrator role. You can review packages and past jobs here.</div>'}

      <div id="live-deploy"></div>

      <div class="card" style="margin-bottom:18px">
        <div class="card-head">
          <h2>Packages</h2>
          <div class="actions">${store.isAdmin ? '<button class="btn btn-sm" data-act="upload">＋ Upload</button>' : ''}</div>
        </div>
        <div class="card-body flush">
          ${packages.length ? `
          <div class="table-wrap"><table class="data">
            <thead><tr>
              <th>Package</th><th>File</th><th>Type</th><th class="num">Size</th>
              <th>Install switches</th><th>Uploaded</th><th></th>
            </tr></thead>
            <tbody>
              ${packages.map((p) => `
                <tr>
                  <td>
                    <div class="row-stack">
                      <span class="primary-cell">${esc(p.name)}</span>
                      <span class="sub-cell">${[p.version, p.publisher].filter(Boolean).map(esc).join(' · ') || '<span class="faint">—</span>'}</span>
                    </div>
                  </td>
                  <td class="mono small trunc">${esc(p.original_name)}
                    ${p.exists ? '' : '<span class="badge danger">file missing</span>'}</td>
                  <td><span class="badge">${esc(p.kind.toUpperCase())}</span></td>
                  <td class="num small">${esc(fmtBytes(p.size_bytes))}</td>
                  <td class="mono small">${val(p.install_args)}</td>
                  <td class="small faint">${esc(relTime(p.created_at))}<br>${esc(p.uploaded_by || '')}</td>
                  <td class="actions">
                    ${store.isAdmin && p.exists ? `<button class="btn btn-sm btn-primary" data-install="${p.id}">Install…</button>` : ''}
                    ${store.isAdmin ? `<button class="btn btn-sm" data-edit-pkg="${p.id}">Edit</button>` : ''}
                    ${store.isAdmin ? `<button class="btn btn-sm btn-danger" data-del-pkg="${p.id}">Delete</button>` : ''}
                  </td>
                </tr>`).join('')}
            </tbody>
          </table></div>`
          : `<div class="empty">
               <h3>No packages uploaded</h3>
               <p>Upload an .msi or .exe, give it the silent-install switches, and push it to any scanned Windows machine.</p>
               ${store.isAdmin ? '<button class="btn btn-primary" data-act="upload">＋ Upload a package</button>' : ''}
             </div>`}
        </div>
      </div>

      <div class="card">
        <div class="card-head"><h2>Recent deployments</h2></div>
        <div class="card-body flush" id="deploy-history">${historyTable(history.rows)}</div>
      </div>`;

    root.addEventListener('click', async (event) => {
      if (event.target.closest('[data-act=upload]')) { if (await uploadDialog()) reload(); return; }
      if (event.target.closest('[data-act=share]'))  { if (await shareDialog(share)) reload(); return; }
      if (event.target.closest('[data-act=browse]')) { if (await browseDialog()) reload(); return; }

      const install = event.target.closest('[data-install]');
      if (install) {
        const pkg = packages.find((p) => p.id === Number(install.dataset.install));
        await installDialog(pkg, root);
        return;
      }

      const editPkg = event.target.closest('[data-edit-pkg]');
      if (editPkg) {
        const pkg = packages.find((p) => p.id === Number(editPkg.dataset.editPkg));
        if (await editPackageDialog(pkg)) reload();
        return;
      }

      const delPkg = event.target.closest('[data-del-pkg]');
      if (delPkg) {
        const pkg = packages.find((p) => p.id === Number(delPkg.dataset.delPkg));
        const ok = await confirmDialog({
          title: `Delete "${pkg.name}"?`,
          message: 'The uploaded file is removed from the portal.',
          detail: 'Machines it was already installed on are unaffected. Past deployment records are kept.',
          confirmLabel: 'Delete package', danger: true,
        });
        if (!ok) return;
        await api.del(`/api/deploy/packages/${pkg.id}`);
        toast('Package deleted.', 'info');
        reload();
        return;
      }

      const openJob = event.target.closest('[data-open-job]');
      if (openJob) await jobDetail(openJob.dataset.openJob);
    });

    const running = history.rows.find((d) => d.running || d.status === 'running');
    if (running) watchJob(running.id, root);
  },
};

function reload() {
  window.dispatchEvent(new CustomEvent('portal:refresh'));
}

function stopPolling() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
}

/* ------------------------------------------------------------ history --- */

function historyTable(rows) {
  if (!rows.length) {
    return '<div class="empty"><h3>Nothing deployed yet</h3><p>Install a package, or remove software from an asset’s Software tab.</p></div>';
  }
  return `<div class="table-wrap"><table class="data">
    <thead><tr>
      <th>When</th><th>Action</th><th>Software</th><th>Result</th>
      <th class="num">Machines</th><th class="num">OK</th><th class="num">Failed</th><th>By</th><th></th>
    </tr></thead>
    <tbody>
      ${rows.map((d) => `
        <tr>
          <td class="nowrap small">${esc(fmtDateTime(d.started_at))}</td>
          <td><span class="badge ${d.action === 'uninstall' ? 'warn' : 'info'}">${esc(d.action)}</span></td>
          <td class="trunc">${esc(d.package_name || d.software_name || '—')}</td>
          <td>${d.running ? '<span class="badge info"><span class="dot"></span>Running</span>' : statusBadge(d.status)}</td>
          <td class="num">${d.target_count}</td>
          <td class="num">${d.succeeded}</td>
          <td class="num">${d.failed ? `<span class="badge danger">${d.failed}</span>` : 0}</td>
          <td class="small faint">${esc(d.requested_by || '')}</td>
          <td class="actions"><button class="btn btn-sm" data-open-job="${d.id}">Details</button></td>
        </tr>`).join('')}
    </tbody>
  </table></div>`;
}

async function jobDetail(id) {
  const job = await api.get(`/api/deploy/${id}`);
  await modal({
    title: `${job.action === 'install' ? 'Install' : 'Uninstall'} — ${job.package_name || job.software_name}`,
    subtitle: `${fmtDateTime(job.started_at)} · requested by ${job.requested_by} · ${job.message || job.status}`,
    wide: true,
    body: `
      <div class="table-wrap" style="max-height:460px;overflow-y:auto">
        <table class="data">
          <thead><tr><th>Machine</th><th>Result</th><th class="num">Exit code</th><th>Detail</th><th>Command</th></tr></thead>
          <tbody>
            ${job.targets.map((t) => `
              <tr>
                <td class="primary-cell">${esc(t.asset_name || t.host)}</td>
                <td>${targetBadge(t)}</td>
                <td class="num mono small">${t.exit_code === null || t.exit_code === undefined ? '—' : t.exit_code}</td>
                <td class="small">${esc(t.output || t.error || '')}</td>
                <td class="mono small trunc" title="${esc(t.command || '')}">${esc(t.command || '')}</td>
              </tr>`).join('')}
          </tbody>
        </table>
      </div>`,
    footer: '<button class="btn btn-primary" data-act="ok" type="button">Close</button>',
    onMount(dialog, close) {
      dialog.querySelector('[data-act=ok]').addEventListener('click', () => close(true));
    },
  });
}

function targetBadge(t) {
  if (t.status === 'success') return '<span class="badge ok">Success</span>';
  if (t.status === 'running') return '<span class="badge info"><span class="dot"></span>Running</span>';
  if (t.status === 'skipped') return '<span class="badge">Skipped</span>';
  if (t.status === 'pending') return '<span class="badge">Queued</span>';
  return '<span class="badge danger">Failed</span>';
}

/* --------------------------------------------------------- live panel --- */

export function watchJob(deploymentId, root) {
  if (!deploymentId) return;
  stopPolling();

  const host = $('#live-deploy', root) || $('#live-deploy');
  if (!host) return;

  const paint = (job) => {
    const done = !job.running && job.status !== 'running';
    host.innerHTML = `
      <div class="card" style="margin-bottom:18px;border-color:var(--accent)">
        <div class="card-head">
          <h2>${done ? 'Deployment finished' : 'Deployment running'} — ${esc(job.package_name || job.software_name || '')}</h2>
          <div class="actions"><button class="btn btn-sm" data-open-job="${job.id}">Details</button></div>
        </div>
        <div class="card-body">
          <div class="row" style="justify-content:space-between;margin-bottom:6px">
            <span class="small">${done ? statusBadge(job.status) : '<span class="spinner"></span> working'}</span>
            <span class="small muted">${job.progress}%</span>
          </div>
          <div class="meter" style="height:9px"><i style="width:${job.progress}%"></i></div>
          <div class="table-wrap" style="margin-top:14px;max-height:260px;overflow-y:auto">
            <table class="data"><tbody>
              ${job.targets.map((t) => `
                <tr>
                  <td class="primary-cell">${esc(t.asset_name || t.host)}</td>
                  <td style="width:120px">${targetBadge(t)}</td>
                  <td class="small">${esc(t.output || t.error || '')}</td>
                </tr>`).join('')}
            </tbody></table>
          </div>
          ${job.message ? `<p class="small muted" style="margin:12px 0 0">${esc(job.message)}</p>` : ''}
        </div>
      </div>`;

    if (done) {
      stopPolling();
      window.dispatchEvent(new CustomEvent('portal:counts'));
    }
  };

  const poll = async () => {
    try { paint(await api.get(`/api/deploy/${deploymentId}`)); }
    catch { stopPolling(); }
  };
  poll();
  pollTimer = setInterval(poll, 1500);
}

/* ----------------------------------------------------- package share --- */

async function shareDialog(share) {
  const saved = await modal({
    title: 'Package share',
    subtitle: 'Deploy installers straight from a folder instead of uploading each one.',
    body: `
      <div class="inline-error" data-error hidden></div>
      <div class="inline-note">
        Point this at a folder the portal can read — a UNC path like <span class="mono">\\\\server\\packages</span>,
        or a local one. The portal reads it as the account it runs under, so that account needs access.
        Nothing is copied into the portal; deployments read the file from here each time.
      </div>
      <div class="field">
        <label>Folder</label>
        <input name="path" value="${esc(share.path || '')}" placeholder="\\\\fileserver\\software$\\packages">
        <span class="help">Leave blank to stop using a share.</span>
      </div>
      <label class="check">
        <input type="checkbox" name="enabled" ${share.enabled ? 'checked' : ''}>
        <span>Use this share for deployments</span>
      </label>
      <div data-check></div>`,
    footer: `<button class="btn left" data-act="test" type="button">Test access</button>
             <button class="btn" data-act="cancel" type="button">Cancel</button>
             <button class="btn btn-primary" data-act="save" type="button">Save</button>`,
    onMount(dialog, close) {
      const box = dialog.querySelector('[data-error]');
      const check = dialog.querySelector('[data-check]');

      const save = async (silent) => {
        const payload = {
          path: dialog.querySelector('[name=path]').value.trim() || null,
          enabled: dialog.querySelector('[name=enabled]').checked,
        };
        const result = await api.put('/api/deploy/share', payload);
        if (!silent) { toast('Package share saved.'); close(true); }
        return result;
      };

      dialog.querySelector('[data-act=test]').addEventListener('click', async () => {
        check.innerHTML = '<p class="small muted"><span class="spinner"></span> Checking…</p>';
        try {
          const result = await save(true);
          check.innerHTML = result.reachable
            ? '<div class="inline-note">The portal can read that folder.</div>'
            : `<div class="inline-error">${esc(result.reason || 'Not reachable')}</div>`;
        } catch (err) {
          check.innerHTML = `<div class="inline-error">${esc(err.message)}</div>`;
        }
      });

      dialog.querySelector('[data-act=cancel]').addEventListener('click', () => close(false));
      dialog.querySelector('[data-act=save]').addEventListener('click', async (event) => {
        event.target.disabled = true;
        try {
          await save(false);
        } catch (err) {
          box.hidden = false; box.textContent = err.message;
          event.target.disabled = false;
        }
      });
    },
  });
  return saved === true;
}

async function browseDialog() {
  let currentPath = '';

  const added = await modal({
    title: 'Add a package from the share',
    subtitle: 'Registers a file that is already on the share. Nothing is copied.',
    wide: true,
    body: '<div data-browser><p class="small muted"><span class="spinner"></span> Reading the share…</p></div>',
    footer: '<button class="btn btn-primary" data-act="close" type="button">Close</button>',
    onMount(dialog, close) {
      const host = dialog.querySelector('[data-browser]');

      const load = async (subPath) => {
        currentPath = subPath || '';
        host.innerHTML = '<p class="small muted"><span class="spinner"></span> Reading…</p>';
        try {
          const listing = await api.get(`/api/deploy/share/browse?path=${encodeURIComponent(currentPath)}`);
          host.innerHTML = `
            <div class="row small muted" style="margin-bottom:10px">
              <span class="mono">${esc(listing.root)}${listing.path ? '\\' + esc(listing.path) : ''}</span>
              ${listing.parent !== null ? '<button class="btn btn-sm" data-up>↑ Up</button>' : ''}
            </div>
            ${listing.folders.length ? `<div class="row" style="gap:6px;margin-bottom:12px">
              ${listing.folders.map((f) => `<button class="btn btn-sm" data-folder="${esc(f.path)}">📁 ${esc(f.name)}</button>`).join('')}
            </div>` : ''}
            ${listing.files.length ? `
              <div class="table-wrap" style="max-height:340px;overflow-y:auto">
                <table class="data">
                  <thead><tr><th>File</th><th>Type</th><th class="num">Size</th><th></th></tr></thead>
                  <tbody>
                    ${listing.files.map((f) => `
                      <tr>
                        <td class="primary-cell mono small">${esc(f.name)}</td>
                        <td><span class="badge">${esc(f.kind.toUpperCase())}</span></td>
                        <td class="num small">${esc(fmtBytes(f.size_bytes))}</td>
                        <td class="actions"><button class="btn btn-sm btn-primary" data-add="${esc(f.path)}" data-name="${esc(f.name)}">Add</button></td>
                      </tr>`).join('')}
                  </tbody>
                </table>
              </div>`
            : '<p class="muted small" style="margin:0">No deployable files in this folder.</p>'}`;
        } catch (err) {
          host.innerHTML = `<div class="inline-error">${esc(err.message)}</div>`;
        }
      };

      dialog.querySelector('[data-act=close]').addEventListener('click', () => close(false));

      dialog.addEventListener('click', async (event) => {
        if (event.target.closest('[data-up]')) {
          const parts = currentPath.split('\\').filter(Boolean);
          parts.pop();
          return load(parts.join('\\'));
        }
        const folder = event.target.closest('[data-folder]');
        if (folder) return load(folder.dataset.folder);

        const add = event.target.closest('[data-add]');
        if (add) {
          const meta = await packageMetaDialog(add.dataset.name);
          if (!meta) return;
          try {
            await api.post('/api/deploy/share/link', { path: add.dataset.add, ...meta });
            toast(`"${meta.name}" added from the share.`);
            close(true);
          } catch (err) { toast(err.message, 'error', 9000); }
        }
      });

      load('');
    },
  });
  return added === true;
}

async function packageMetaDialog(fileName) {
  return modal({
    title: `Add ${fileName}`,
    body: `
      <div class="form-grid">
        <div class="field required"><label>Display name</label>
          <input name="name" value="${esc(fileName.replace(/\.[^.]+$/, ''))}"></div>
        <div class="field"><label>Version</label><input name="version"></div>
        <div class="field"><label>Publisher</label><input name="publisher"></div>
        <div class="field"><label>Silent install switches</label>
          <input name="install_args" value="${/\.msi$/i.test(fileName) ? '/qn /norestart' : ''}"></div>
        <div class="field span-2"><label>Detect as</label>
          <input name="detect_name" placeholder="Leave blank to use the display name"></div>
      </div>`,
    footer: `<button class="btn" data-act="cancel" type="button">Cancel</button>
             <button class="btn btn-primary" data-act="ok" type="button">Add package</button>`,
    onMount(dialog, close) {
      dialog.querySelector('[data-act=cancel]').addEventListener('click', () => close(null));
      dialog.querySelector('[data-act=ok]').addEventListener('click', () => close(formData(dialog)));
    },
  });
}

/* ------------------------------------------------------------ upload --- */

async function uploadDialog() {
  const done = await modal({
    title: 'Upload a package',
    subtitle: 'An .msi or .exe the portal can push to your machines.',
    wide: true,
    body: `
      <div class="inline-error" data-error hidden></div>
      <div class="form-grid">
        <div class="field span-2 required"><label>Installer file</label>
          <input type="file" id="pkg-file" accept=".msi,.exe,.msu,.msp,.ps1,.bat,.cmd">
          <span class="help" id="pkg-file-info">MSI, EXE, MSU, MSP, PS1, BAT or CMD.</span></div>
        <div class="field required"><label>Display name</label>
          <input name="name" placeholder="7-Zip"></div>
        <div class="field"><label>Version</label><input name="version" placeholder="24.07"></div>
        <div class="field"><label>Publisher</label><input name="publisher" placeholder="Igor Pavlov"></div>
        <div class="field"><label>Silent install switches</label>
          <input name="install_args" id="pkg-args" placeholder="/qn /norestart">
          <span class="help" id="pkg-args-help">Filled in automatically for MSI. An EXE needs the vendor's own switch, often <span class="mono">/S</span> or <span class="mono">/silent</span>.</span></div>
        <div class="field span-2"><label>Detect as</label>
          <input name="detect_name" placeholder="Leave blank to use the display name">
          <span class="help">Used to show which machines already have it, matched against the scanned software name.</span></div>
        <div class="field span-2"><label>Notes</label><input name="notes"></div>
      </div>
      <div class="inline-note" id="pkg-progress" hidden>
        <div class="row" style="justify-content:space-between"><span>Uploading…</span><span id="pkg-pct">0%</span></div>
        <div class="meter" style="margin-top:6px"><i id="pkg-bar" style="width:0%"></i></div>
      </div>`,
    footer: `
      <button class="btn" data-act="cancel" type="button">Cancel</button>
      <button class="btn btn-primary" data-act="save" type="button" disabled>Upload</button>`,
    onMount(dialog, close) {
      const errorBox = dialog.querySelector('[data-error]');
      const fileInput = dialog.querySelector('#pkg-file');
      const nameInput = dialog.querySelector('[name=name]');
      const argsInput = dialog.querySelector('#pkg-args');
      const save = dialog.querySelector('[data-act=save]');

      fileInput.addEventListener('change', () => {
        const file = fileInput.files[0];
        save.disabled = !file;
        if (!file) return;
        dialog.querySelector('#pkg-file-info').textContent =
          `${file.name} · ${fmtBytes(file.size)}`;
        if (!nameInput.value) nameInput.value = file.name.replace(/\.[^.]+$/, '');
        if (!argsInput.value && /\.msi$/i.test(file.name)) argsInput.value = '/qn /norestart';
      });

      dialog.querySelector('[data-act=cancel]').addEventListener('click', () => close(false));

      save.addEventListener('click', async () => {
        const file = fileInput.files[0];
        if (!file) return;
        save.disabled = true;

        const query = new URLSearchParams({ filename: file.name });
        for (const field of ['name', 'version', 'publisher', 'install_args', 'detect_name', 'notes']) {
          const node = dialog.querySelector(`[name=${field}]`);
          if (node && node.value.trim()) query.set(field, node.value.trim());
        }

        const progress = dialog.querySelector('#pkg-progress');
        const bar = dialog.querySelector('#pkg-bar');
        const pct = dialog.querySelector('#pkg-pct');
        progress.hidden = false;

        // XHR rather than fetch: it reports upload progress, and an installer
        // can be large enough that a silent wait feels broken.
        await new Promise((resolve) => {
          const xhr = new XMLHttpRequest();
          xhr.open('POST', `/api/deploy/packages?${query}`);
          xhr.upload.addEventListener('progress', (e) => {
            if (!e.lengthComputable) return;
            const percent = Math.round((e.loaded / e.total) * 100);
            bar.style.width = `${percent}%`;
            pct.textContent = `${percent}%`;
          });
          xhr.addEventListener('load', () => {
            if (xhr.status >= 200 && xhr.status < 300) {
              toast('Package uploaded.');
              close(true);
            } else {
              let message = `Upload failed (${xhr.status})`;
              try { message = JSON.parse(xhr.responseText).error || message; } catch { /* keep default */ }
              errorBox.hidden = false;
              errorBox.textContent = message;
              progress.hidden = true;
              save.disabled = false;
            }
            resolve();
          });
          xhr.addEventListener('error', () => {
            errorBox.hidden = false;
            errorBox.textContent = 'The upload could not reach the server.';
            progress.hidden = true;
            save.disabled = false;
            resolve();
          });
          xhr.send(file);
        });
      });
    },
  });
  return done === true;
}

async function editPackageDialog(pkg) {
  const saved = await modal({
    title: `Edit ${pkg.name}`,
    subtitle: pkg.original_name,
    body: `
      <div class="inline-error" data-error hidden></div>
      <div class="form-grid">
        <div class="field required"><label>Display name</label><input name="name" value="${esc(pkg.name)}"></div>
        <div class="field"><label>Version</label><input name="version" value="${esc(pkg.version || '')}"></div>
        <div class="field"><label>Publisher</label><input name="publisher" value="${esc(pkg.publisher || '')}"></div>
        <div class="field"><label>Silent install switches</label><input name="install_args" value="${esc(pkg.install_args || '')}"></div>
        <div class="field span-2"><label>Detect as</label><input name="detect_name" value="${esc(pkg.detect_name || '')}"></div>
        <div class="field span-2"><label>Notes</label><input name="notes" value="${esc(pkg.notes || '')}"></div>
      </div>`,
    footer: `
      <button class="btn" data-act="cancel" type="button">Cancel</button>
      <button class="btn btn-primary" data-act="save" type="button">Save changes</button>`,
    onMount(dialog, close) {
      dialog.querySelector('[data-act=cancel]').addEventListener('click', () => close(false));
      dialog.querySelector('[data-act=save]').addEventListener('click', async (event) => {
        event.target.disabled = true;
        const payload = {};
        for (const f of ['name', 'version', 'publisher', 'install_args', 'detect_name', 'notes']) {
          payload[f] = dialog.querySelector(`[name=${f}]`).value.trim();
        }
        try {
          await api.put(`/api/deploy/packages/${pkg.id}`, payload);
          toast('Package updated.');
          close(true);
        } catch (err) {
          const box = dialog.querySelector('[data-error]');
          box.hidden = false; box.textContent = err.message;
          event.target.disabled = false;
        }
      });
    },
  });
  return saved === true;
}

/* ----------------------------------------------------------- install --- */

export async function installDialog(pkg, root) {
  const targets = await api.get(`/api/deploy/install-targets?package_id=${pkg.id}`);

  const started = await modal({
    title: `Install ${pkg.name}`,
    subtitle: `${pkg.original_name} · ${fmtBytes(pkg.size_bytes)} · runs with ${pkg.install_args || 'no switches'}`,
    wide: true,
    body: `
      <div class="inline-error" data-error hidden></div>
      ${pkg.install_args ? '' : `<div class="inline-note"><b>No silent switches are set.</b>
        Without them an installer may open a window on the user's screen, or wait forever for a click.
        Cancel and edit the package if you are not sure.</div>`}

      <div class="row" style="margin-bottom:8px">
        <input class="t-filter" placeholder="Filter machines…" style="max-width:280px">
        <span class="spacer" style="flex:1"></span>
        <button class="btn btn-sm" data-sel="none">Select none</button>
        <button class="btn btn-sm" data-sel="missing">Select those without it</button>
        <button class="btn btn-sm" data-sel="all">Select all</button>
      </div>

      <div class="table-wrap" style="max-height:380px;overflow-y:auto">
        <table class="data">
          <thead><tr><th style="width:34px"></th><th>Machine</th><th>Already installed</th><th>Assigned to</th><th>OS</th><th>Location</th></tr></thead>
          <tbody>
            ${targets.map((t) => `
              <tr data-row="${esc((t.name + ' ' + (t.assigned_to || '')).toLowerCase())}" data-has="${t.installed_version ? '1' : '0'}">
                <td><input type="checkbox" data-target="${t.id}"></td>
                <td class="primary-cell">${assetGlyph(t.asset_type)} ${esc(t.name)}</td>
                <td class="small">${t.installed_version
                  ? `<span class="badge warn">${esc(t.installed_version)}</span>`
                  : '<span class="faint">—</span>'}</td>
                <td class="small trunc">${val(t.assigned_to)}</td>
                <td class="small trunc">${val(t.os)}</td>
                <td><span class="pill-loc">${esc(t.location_code)}</span></td>
              </tr>`).join('')}
          </tbody>
        </table>
      </div>
      <div class="field" style="margin-top:12px">
        <label>Override install switches (optional)</label>
        <input name="args" value="${esc(pkg.install_args || '')}">
      </div>`,
    footer: `
      <span class="left small muted" data-count>0 machines selected</span>
      <button class="btn" data-act="cancel" type="button">Cancel</button>
      <button class="btn btn-primary" data-act="go" type="button" disabled>Install</button>`,
    onMount(dialog, close) {
      const errorBox = dialog.querySelector('[data-error]');
      const go = dialog.querySelector('[data-act=go]');
      const counter = dialog.querySelector('[data-count]');

      const boxes = () => $$('[data-target]', dialog);
      const chosen = () => boxes().filter((b) => b.checked);
      const sync = () => {
        const n = chosen().length;
        counter.textContent = `${n} machine${n === 1 ? '' : 's'} selected`;
        go.disabled = n === 0;
      };

      dialog.addEventListener('change', (e) => { if (e.target.matches('[data-target]')) sync(); });

      dialog.querySelector('.t-filter').addEventListener('input', (e) => {
        const term = e.target.value.trim().toLowerCase();
        for (const tr of $$('[data-row]', dialog)) {
          tr.hidden = term !== '' && !tr.dataset.row.includes(term);
        }
      });

      for (const button of $$('[data-sel]', dialog)) {
        button.addEventListener('click', () => {
          const mode = button.dataset.sel;
          for (const tr of $$('[data-row]', dialog)) {
            const box = tr.querySelector('[data-target]');
            if (tr.hidden) { box.checked = false; continue; }
            box.checked = mode === 'all' || (mode === 'missing' && tr.dataset.has === '0');
          }
          sync();
        });
      }

      dialog.querySelector('[data-act=cancel]').addEventListener('click', () => close(null));
      go.addEventListener('click', async () => {
        const ids = chosen().map((b) => Number(b.dataset.target));
        const names = chosen().map((b) => b.closest('tr').querySelector('.primary-cell').textContent.trim());

        const ok = await confirmDialog({
          title: `Install ${pkg.name} on ${ids.length} machine(s)?`,
          message: `This runs "${pkg.original_name} ${dialog.querySelector('[name=args]').value}" on each of them, as an administrator.`,
          detail: names.slice(0, 8).join(', ') + (names.length > 8 ? ` and ${names.length - 8} more` : ''),
          confirmLabel: `Install on ${ids.length}`,
          danger: true,
        });
        if (!ok) return;

        go.disabled = true;
        try {
          const result = await api.post('/api/deploy/install', {
            package_id: pkg.id,
            asset_ids: ids,
            args: dialog.querySelector('[name=args]').value.trim() || null,
          });
          close(result);
        } catch (err) {
          errorBox.hidden = false; errorBox.textContent = err.message;
          go.disabled = false;
        }
      });
      sync();
    },
  });

  if (started) {
    toast(`Installing on ${started.targets} machine(s)…`, 'info');
    watchJob(started.deploymentId, root);
    if (!root) window.portalNavigate('#/deploy');
  }
  return started;
}

/* --------------------------------------------------------- uninstall --- */

/**
 * Remove a title. `presetAssetIds` comes from an asset's Software tab (one
 * machine); leaving it out lets the user pick from everywhere it is installed.
 */
export async function uninstallDialog(softwareName, presetAssetIds = null) {
  const targets = presetAssetIds
    ? (await api.get(`/api/deploy/software-targets?software_name=${encodeURIComponent(softwareName)}`))
        .filter((t) => presetAssetIds.includes(t.id))
    : await api.get(`/api/deploy/software-targets?software_name=${encodeURIComponent(softwareName)}`);

  if (!targets.length) {
    toast(`No scanned machine currently reports "${softwareName}" as installed.`, 'error', 9000);
    return null;
  }

  const started = await modal({
    title: `Uninstall ${softwareName}`,
    subtitle: `Recorded on ${targets.length} machine(s)`,
    wide: true,
    body: `
      <div class="inline-error" data-error hidden></div>
      <div class="row" style="margin-bottom:8px">
        <span class="spacer" style="flex:1"></span>
        <button class="btn btn-sm" data-sel="none">Select none</button>
        <button class="btn btn-sm" data-sel="all">Select all</button>
      </div>
      <div class="table-wrap" style="max-height:340px;overflow-y:auto">
        <table class="data">
          <thead><tr><th style="width:34px"></th><th>Machine</th><th>Version</th><th>Assigned to</th><th>Location</th></tr></thead>
          <tbody>
            ${targets.map((t) => `
              <tr>
                <td><input type="checkbox" data-target="${t.id}" ${presetAssetIds ? 'checked' : ''}></td>
                <td class="primary-cell">${assetGlyph(t.asset_type)} ${esc(t.name)}</td>
                <td class="mono small">${val(t.version)}</td>
                <td class="small trunc">${val(t.assigned_to)}</td>
                <td><span class="pill-loc">${esc(t.location_code)}</span></td>
              </tr>`).join('')}
          </tbody>
        </table>
      </div>
      <div data-preview style="margin-top:12px"></div>`,
    footer: `
      <span class="left small muted" data-count></span>
      <button class="btn" data-act="cancel" type="button">Cancel</button>
      <button class="btn btn-danger" data-act="go" type="button">Uninstall</button>`,
    onMount(dialog, close) {
      const errorBox = dialog.querySelector('[data-error]');
      const go = dialog.querySelector('[data-act=go]');
      const counter = dialog.querySelector('[data-count]');
      const previewBox = dialog.querySelector('[data-preview]');

      const boxes = () => $$('[data-target]', dialog);
      const chosen = () => boxes().filter((b) => b.checked);

      const refreshPreview = debounce(async () => {
        const ids = chosen().map((b) => b.dataset.target);
        counter.textContent = `${ids.length} machine${ids.length === 1 ? '' : 's'} selected`;
        go.disabled = ids.length === 0;
        if (!ids.length) { previewBox.innerHTML = ''; return; }

        try {
          const preview = await api.get(
            `/api/deploy/uninstall/preview?software_name=${encodeURIComponent(softwareName)}&asset_ids=${ids.join(',')}`
          );
          const sample = preview.rows.find((r) => r.command);
          previewBox.innerHTML = `
            ${sample ? `<div class="inline-note"><b>This will run:</b><br>
              <span class="mono">${esc(sample.command)}</span></div>` : ''}
            ${preview.interactive.length ? `<div class="inline-error" style="margin-top:8px">
              <b>Not silent on ${preview.interactive.length} machine(s).</b> ${esc(preview.interactive.slice(0, 5).join(', '))}
              — the vendor's uninstaller may open a window on the user's screen or wait for a click.</div>` : ''}
            ${preview.unknown.length ? `<div class="inline-error" style="margin-top:8px">
              <b>No uninstall command recorded</b> for ${esc(preview.unknown.slice(0, 5).join(', '))}. Re-scan those machines first.</div>` : ''}`;
        } catch (err) {
          previewBox.innerHTML = `<div class="inline-error">${esc(err.message)}</div>`;
        }
      }, 250);

      dialog.addEventListener('change', (e) => { if (e.target.matches('[data-target]')) refreshPreview(); });
      for (const button of $$('[data-sel]', dialog)) {
        button.addEventListener('click', () => {
          for (const b of boxes()) b.checked = button.dataset.sel === 'all';
          refreshPreview();
        });
      }

      dialog.querySelector('[data-act=cancel]').addEventListener('click', () => close(null));
      go.addEventListener('click', async () => {
        const ids = chosen().map((b) => Number(b.dataset.target));
        const names = chosen().map((b) => b.closest('tr').querySelector('.primary-cell').textContent.trim());

        const ok = await confirmDialog({
          title: `Uninstall ${softwareName} from ${ids.length} machine(s)?`,
          message: 'The software is removed from those machines. This cannot be undone from the portal.',
          detail: names.slice(0, 8).join(', ') + (names.length > 8 ? ` and ${names.length - 8} more` : ''),
          confirmLabel: `Uninstall from ${ids.length}`,
          danger: true,
        });
        if (!ok) return;

        go.disabled = true;
        try {
          close(await api.post('/api/deploy/uninstall', { software_name: softwareName, asset_ids: ids }));
        } catch (err) {
          errorBox.hidden = false; errorBox.textContent = err.message;
          go.disabled = false;
        }
      });

      refreshPreview();
    },
  });

  if (started) {
    toast(`Uninstalling from ${started.targets} machine(s)…`, 'info');
    window.portalNavigate('#/deploy');
  }
  return started;
}
