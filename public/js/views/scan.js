import {
  $, $$, esc, val, fmtDateTime, relTime, titleCase, toast, modal, confirmDialog, formData, statusBadge,
} from '../util.js';
import { api } from '../api.js';
import { store } from '../store.js';

const METHOD_LABELS = {
  discovery: 'Discovery sweep',
  windows: 'Windows (WMI)',
  snmp: 'SNMP',
  ssh: 'SSH',
};

let pollTimer = null;

export default {
  async render(root) {
    stopPolling();

    const [targets, runsResult, credentials, capabilities] = await Promise.all([
      api.get('/api/scan/targets'),
      api.get('/api/scan/runs?limit=15'),
      store.isAdmin ? api.get('/api/scan/credentials') : Promise.resolve([]),
      api.get('/api/scan/capabilities'),
    ]);

    root.innerHTML = `
      <div class="view-head">
        <div>
          <h1>Network scanning</h1>
          <div class="sub">Discover what is on the network and inventory it - agentlessly, over WMI, SNMP and SSH.</div>
        </div>
        <div class="actions">
          ${store.isAdmin ? '<button class="btn" data-act="quick">Quick scan…</button>' : ''}
          ${store.isAdmin ? '<button class="btn btn-primary" data-act="add-target">＋ New scan target</button>' : ''}
        </div>
      </div>

      ${store.isAdmin ? '' : '<div class="inline-note" style="margin-bottom:16px">Running and configuring scans needs the administrator role. You can still review targets and past runs.</div>'}

      <div class="card" style="margin-bottom:18px">
        <div class="card-head"><h2>What this server can scan</h2></div>
        <div class="card-body">
          <div class="detail-grid">
            ${capabilityItem('Discovery sweep', capabilities.discovery, 'TCP port probe across a range, plus reverse DNS and MAC vendor lookup. Needs no special privileges.')}
            ${capabilityItem('Windows (WMI/CIM)', capabilities.windows, capabilities.notes.windows)}
            ${capabilityItem('SNMP', capabilities.snmp, capabilities.notes.snmp)}
            ${capabilityItem('SSH (Linux/macOS)', capabilities.ssh, capabilities.notes.ssh)}
          </div>
        </div>
      </div>

      <div id="live-run"></div>

      <div class="card" style="margin-bottom:18px">
        <div class="card-head">
          <h2>Scan targets</h2>
          <div class="actions">${store.isAdmin ? '<button class="btn btn-sm" data-act="add-target">＋ Add</button>' : ''}</div>
        </div>
        <div class="card-body flush">
          ${targets.length ? `
          <div class="table-wrap"><table class="data">
            <thead><tr>
              <th>Target</th><th>Range</th><th class="num">Hosts</th><th>Methods</th>
              <th>Location</th><th>Schedule</th><th>Last run</th><th></th>
            </tr></thead>
            <tbody>
              ${targets.map((t) => `
                <tr>
                  <td>
                    <div class="row-stack">
                      <span class="primary-cell">${esc(t.name)}</span>
                      <span class="sub-cell">${t.enabled ? '' : 'disabled · '}${esc(t.notes || '')}</span>
                    </div>
                  </td>
                  <td class="mono small">${esc(t.value)}</td>
                  <td class="num">${t.host_count}</td>
                  <td class="small">${t.methods.map((m) => `<span class="badge">${esc(METHOD_LABELS[m] || m)}</span>`).join(' ')}</td>
                  <td>${t.location_code ? `<span class="pill-loc">${esc(t.location_code)}</span>` : '<span class="faint">—</span>'}</td>
                  <td class="small">${t.schedule_minutes ? esc(describeSchedule(t.schedule_minutes)) : '<span class="faint">Manual</span>'}</td>
                  <td class="small">${t.last_run_at
                    ? `${esc(relTime(t.last_run_at))} ${t.last_status ? statusBadge(t.last_status) : ''}`
                    : '<span class="faint">Never</span>'}</td>
                  <td class="actions">
                    ${store.isAdmin ? `<button class="btn btn-sm btn-primary" data-run="${t.id}">Run</button>` : ''}
                    ${store.isAdmin ? `<button class="btn btn-sm" data-edit-target="${t.id}">Edit</button>` : ''}
                    ${store.isAdmin ? `<button class="btn btn-sm btn-danger" data-del-target="${t.id}">Delete</button>` : ''}
                  </td>
                </tr>`).join('')}
            </tbody>
          </table></div>`
          : `<div class="empty">
               <h3>No scan targets yet</h3>
               <p>A target is an address range plus the methods and credentials to use on it.</p>
               ${store.isAdmin ? '<button class="btn btn-primary" data-act="add-target">＋ Add your first target</button>' : ''}
             </div>`}
        </div>
      </div>

      ${store.isAdmin ? `
      <div class="card" style="margin-bottom:18px">
        <div class="card-head">
          <h2>Scan credentials</h2>
          <div class="actions"><button class="btn btn-sm" data-act="add-cred">＋ Add</button></div>
        </div>
        <div class="card-body flush">
          ${credentials.length ? `
          <div class="table-wrap"><table class="data">
            <thead><tr><th>Name</th><th>Type</th><th>Account</th><th>Secret</th><th>Notes</th><th></th></tr></thead>
            <tbody>
              ${credentials.map((c) => `
                <tr>
                  <td class="primary-cell">${esc(c.name)}</td>
                  <td><span class="badge ${c.kind === 'windows' ? 'info' : ''}">${esc(METHOD_LABELS[c.kind] || c.kind)}</span></td>
                  <td class="mono small">${val(c.username || (c.kind === 'snmp' ? 'community string' : ''))}</td>
                  <td>${c.has_password || c.has_community
                    ? '<span class="badge ok">Stored</span>'
                    : (c.ssh_key_path ? '<span class="badge">key file</span>' : '<span class="badge warn">None</span>')}</td>
                  <td class="small trunc">${val(c.notes)}</td>
                  <td class="actions">
                    <button class="btn btn-sm" data-edit-cred="${c.id}">Edit</button>
                    <button class="btn btn-sm btn-danger" data-del-cred="${c.id}">Delete</button>
                  </td>
                </tr>`).join('')}
            </tbody>
          </table></div>`
          : `<div class="empty">
               <h3>No credentials stored</h3>
               <p>Without credentials the scanner can still sweep for live hosts and read SNMP with the default community, but it cannot inventory Windows machines.</p>
               <button class="btn btn-primary" data-act="add-cred">＋ Add a credential</button>
             </div>`}
        </div>
      </div>` : ''}

      <div class="card">
        <div class="card-head"><h2>Recent scan runs</h2></div>
        <div class="card-body flush" id="runs-body">${runsTable(runsResult.rows)}</div>
      </div>`;

    root.addEventListener('click', async (event) => {
      if (event.target.closest('[data-act=add-target]')) { if (await targetDialog(null, credentials)) refresh(); return; }
      if (event.target.closest('[data-act=add-cred]'))   { if (await credentialDialog(null)) refresh(); return; }
      if (event.target.closest('[data-act=quick]'))      { await quickScanDialog(credentials, root); return; }

      const runBtn = event.target.closest('[data-run]');
      if (runBtn) {
        runBtn.disabled = true;
        try {
          const result = await api.post(`/api/scan/targets/${runBtn.dataset.run}/run`);
          toast(`Scanning ${result.hosts} host(s)…`, 'info');
          watchRun(result.runId, root);
        } catch (err) {
          toast(err.message, 'error', 10000);
          runBtn.disabled = false;
        }
        return;
      }

      const editTarget = event.target.closest('[data-edit-target]');
      if (editTarget) {
        const target = targets.find((t) => t.id === Number(editTarget.dataset.editTarget));
        if (await targetDialog(target, credentials)) refresh();
        return;
      }

      const delTarget = event.target.closest('[data-del-target]');
      if (delTarget) {
        const target = targets.find((t) => t.id === Number(delTarget.dataset.delTarget));
        const ok = await confirmDialog({
          title: `Delete "${target.name}"?`,
          message: 'The target is removed. Assets it already discovered are kept.',
          confirmLabel: 'Delete target', danger: true,
        });
        if (!ok) return;
        await api.del(`/api/scan/targets/${target.id}`);
        toast('Scan target deleted.', 'info');
        refresh();
        return;
      }

      const editCred = event.target.closest('[data-edit-cred]');
      if (editCred) {
        const credential = credentials.find((c) => c.id === Number(editCred.dataset.editCred));
        if (await credentialDialog(credential)) refresh();
        return;
      }

      const delCred = event.target.closest('[data-del-cred]');
      if (delCred) {
        const credential = credentials.find((c) => c.id === Number(delCred.dataset.delCred));
        const ok = await confirmDialog({
          title: `Delete "${credential.name}"?`,
          message: 'Scans that relied on it will fall back to the portal service account.',
          confirmLabel: 'Delete credential', danger: true,
        });
        if (!ok) return;
        try {
          await api.del(`/api/scan/credentials/${credential.id}`);
          toast('Credential deleted.', 'info');
          refresh();
        } catch (err) { toast(err.message, 'error', 10000); }
        return;
      }

      const openRun = event.target.closest('[data-open-run]');
      if (openRun) await runDetail(openRun.dataset.openRun);

      const cancelRun = event.target.closest('[data-cancel-run]');
      if (cancelRun) {
        try {
          await api.post(`/api/scan/runs/${cancelRun.dataset.cancelRun}/cancel`);
          toast('Cancelling…', 'info');
        } catch (err) { toast(err.message, 'error'); }
      }
    });

    // If a scan is already running when the page opens, show it live.
    const active = runsResult.rows.find((r) => r.running || r.status === 'running');
    if (active) watchRun(active.id, root);
  },
};

function refresh() {
  window.dispatchEvent(new CustomEvent('portal:refresh'));
}

function stopPolling() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
}

/* ------------------------------------------------------- live run --- */

function watchRun(runId, root) {
  if (!runId) return;
  stopPolling();

  const host = $('#live-run', root);
  if (!host) return;

  const paint = (run) => {
    const done = !run.running && run.status !== 'running';
    host.innerHTML = `
      <div class="card" style="margin-bottom:18px;border-color:var(--accent)">
        <div class="card-head">
          <h2>${done ? 'Scan finished' : 'Scan in progress'} — ${esc(run.target_name || 'Scan')}</h2>
          <div class="actions">
            ${done ? '' : `<button class="btn btn-sm btn-danger" data-cancel-run="${run.id}">Cancel</button>`}
            <button class="btn btn-sm" data-open-run="${run.id}">Details</button>
          </div>
        </div>
        <div class="card-body">
          <div class="row" style="justify-content:space-between;margin-bottom:6px">
            <span class="small">${done ? statusBadge(run.status) : `<span class="spinner"></span> ${esc(run.phase || 'working')}`}</span>
            <span class="small muted">${run.progress}%</span>
          </div>
          <div class="meter" style="height:9px"><i style="width:${run.progress}%"></i></div>
          <div class="stat-grid" style="margin-top:14px;margin-bottom:0">
            ${miniStat('Probed', run.hosts_probed)}
            ${miniStat('Responded', run.hosts_alive)}
            ${miniStat('New assets', run.assets_created)}
            ${miniStat('Updated', run.assets_updated)}
            ${miniStat('Failed', run.assets_failed)}
          </div>
          ${run.message ? `<p class="small muted" style="margin:12px 0 0">${esc(run.message)}</p>` : ''}
        </div>
      </div>`;

    if (done) {
      stopPolling();
      refreshRunsTable(root);
      // The asset counts elsewhere in the app are now stale.
      window.dispatchEvent(new CustomEvent('portal:counts'));
    }
  };

  const poll = async () => {
    try {
      const run = await api.get(`/api/scan/runs/${runId}`);
      paint(run);
    } catch {
      stopPolling();
    }
  };

  poll();
  pollTimer = setInterval(poll, 1500);
}

function miniStat(label, value) {
  return `<div class="stat" style="padding:10px 12px">
    <span class="label">${esc(label)}</span>
    <span class="value" style="font-size:20px">${value ?? 0}</span>
  </div>`;
}

async function refreshRunsTable(root) {
  try {
    const result = await api.get('/api/scan/runs?limit=15');
    const body = $('#runs-body', root);
    if (body) body.innerHTML = runsTable(result.rows);
  } catch { /* the page will refresh anyway */ }
}

function runsTable(rows) {
  if (!rows.length) {
    return '<div class="empty"><h3>No scans have run yet</h3><p>Add a target above, or use “Quick scan” to try a range without saving it.</p></div>';
  }
  return `<div class="table-wrap"><table class="data">
    <thead><tr>
      <th>Started</th><th>Target</th><th>Methods</th><th>Result</th>
      <th class="num">Probed</th><th class="num">Alive</th><th class="num">New</th><th class="num">Updated</th><th class="num">Failed</th><th>By</th><th></th>
    </tr></thead>
    <tbody>
      ${rows.map((r) => `
        <tr>
          <td class="nowrap small">${esc(fmtDateTime(r.started_at))}</td>
          <td class="trunc">${esc(r.target_name || '—')}</td>
          <td class="small">${(safeParse(r.methods) || []).map((m) => `<span class="badge">${esc(METHOD_LABELS[m] || m)}</span>`).join(' ')}</td>
          <td>${r.running ? '<span class="badge info"><span class="dot"></span>Running</span>' : statusBadge(r.status)}</td>
          <td class="num">${r.hosts_probed}</td>
          <td class="num">${r.hosts_alive}</td>
          <td class="num">${r.assets_created}</td>
          <td class="num">${r.assets_updated}</td>
          <td class="num">${r.assets_failed ? `<span class="badge danger">${r.assets_failed}</span>` : 0}</td>
          <td class="small faint">${esc(r.triggered_by || '')}</td>
          <td class="actions"><button class="btn btn-sm" data-open-run="${r.id}">Log</button></td>
        </tr>`).join('')}
    </tbody>
  </table></div>`;
}

function safeParse(text) {
  try { return JSON.parse(text); } catch { return []; }
}

async function runDetail(runId) {
  const run = await api.get(`/api/scan/runs/${runId}`);
  await modal({
    title: `Scan log — ${run.target_name || 'Scan'}`,
    subtitle: `${fmtDateTime(run.started_at)} · ${run.status}${run.message ? ` · ${run.message}` : ''}`,
    wide: true,
    body: run.log.length ? `
      <div class="table-wrap" style="max-height:460px;overflow-y:auto">
        <table class="data">
          <thead><tr><th>Host</th><th>Method</th><th>Result</th><th>Message</th><th class="num">Took</th></tr></thead>
          <tbody>
            ${run.log.map((l) => `
              <tr>
                <td class="mono small">${esc(l.host || '')}</td>
                <td class="small">${esc(METHOD_LABELS[l.method] || l.method || '')}</td>
                <td>${l.status === 'ok' ? '<span class="badge ok">OK</span>' : '<span class="badge danger">Failed</span>'}</td>
                <td class="small">${esc(l.message || '')}</td>
                <td class="num small">${l.duration_ms ? `${Math.round(l.duration_ms / 100) / 10}s` : ''}</td>
              </tr>`).join('')}
          </tbody>
        </table>
      </div>`
      : '<p class="muted" style="margin:0">This run produced no per-host log entries.</p>',
    footer: '<button class="btn btn-primary" data-act="ok" type="button">Close</button>',
    onMount(root, close) {
      root.querySelector('[data-act=ok]').addEventListener('click', () => close(true));
    },
  });
}

/* --------------------------------------------------------- dialogs --- */

async function quickScanDialog(credentials, root) {
  const chosen = await modal({
    title: 'Quick scan',
    subtitle: 'Probe a range now without saving it as a target.',
    body: `
      <div class="inline-error" data-error hidden></div>
      <div class="field required">
        <label>Address range or host</label>
        <input name="value" placeholder="10.0.0.0/24   ·   10.0.0.1-50   ·   server01" autofocus>
        <span class="help" data-preview>CIDR, a range, a single address or a host name. Comma-separate several.</span>
      </div>
      <div class="field required">
        <label>File discovered assets under</label>
        <select name="location_id">${store.locationOptions(store.defaultLocationId())}</select>
        <span class="help">Check this - assets filed under the wrong site are tedious to move later.</span>
      </div>
      ${methodsField(['discovery'])}
      ${credentialsField(credentials, [])}
      ${autoAssignField(false)}`,
    footer: `
      <button class="btn" data-act="cancel" type="button">Cancel</button>
      <button class="btn btn-primary" data-act="go" type="button">Start scan</button>`,
    onMount(dialog, close) {
      const errorBox = dialog.querySelector('[data-error]');
      const input = dialog.querySelector('[name=value]');
      const preview = dialog.querySelector('[data-preview]');

      let timer = null;
      input.addEventListener('input', () => {
        clearTimeout(timer);
        timer = setTimeout(async () => {
          if (!input.value.trim()) return;
          try {
            const result = await api.post('/api/scan/targets/preview', { value: input.value });
            preview.innerHTML = `<b>${result.count}</b> address(es): ${result.sample.map(esc).join(', ')}${result.count > result.sample.length ? ` … ${esc(result.last)}` : ''}`;
          } catch (err) {
            preview.textContent = err.message;
          }
        }, 350);
      });

      dialog.querySelector('[data-act=cancel]').addEventListener('click', () => close(null));
      dialog.querySelector('[data-act=go]').addEventListener('click', async (event) => {
        const payload = collectScanForm(dialog);
        if (!payload.value) { errorBox.hidden = false; errorBox.textContent = 'Enter a range or host name.'; return; }
        event.target.disabled = true;
        try {
          close(await api.post('/api/scan/run', payload));
        } catch (err) {
          errorBox.hidden = false; errorBox.textContent = err.message;
          event.target.disabled = false;
        }
      });
    },
  });

  if (chosen) {
    toast(`Scanning ${chosen.hosts} host(s)…`, 'info');
    watchRun(chosen.runId, root);
  }
}

async function targetDialog(existing, credentials) {
  const isEdit = !!existing;
  const t = existing || {
    methods: ['discovery'], credential_ids: [], schedule_minutes: 0,
    enabled: true, kind: 'range', auto_assign: false,
    location_id: store.defaultLocationId(),
  };

  const saved = await modal({
    title: isEdit ? `Edit ${t.name}` : 'New scan target',
    subtitle: 'A range plus the methods and credentials to use on it.',
    wide: true,
    body: `
      <div class="inline-error" data-error hidden></div>
      <div class="form-grid">
        <div class="field required"><label>Name</label>
          <input name="name" value="${esc(t.name || '')}" placeholder="HQ workstations"></div>
        <div class="field required"><label>File assets under</label>
          <select name="location_id">${store.locationOptions(t.location_id ?? store.defaultLocationId())}</select></div>
        <div class="field span-2 required"><label>Address range</label>
          <input name="value" value="${esc(t.value || '')}" placeholder="10.0.0.0/24">
          <span class="help" data-preview>CIDR, a range like 10.0.0.1-50, a single address or a host name. Comma-separate several.</span></div>
      </div>
      ${methodsField(t.methods)}
      ${credentialsField(credentials, t.credential_ids)}
      ${autoAssignField(t.auto_assign)}
      <div class="form-grid">
        <div class="field"><label>Run automatically</label>
          <select name="schedule_minutes">
            ${[[0, 'Manual only'], [60, 'Every hour'], [360, 'Every 6 hours'], [720, 'Every 12 hours'],
               [1440, 'Daily'], [10080, 'Weekly']].map(([v, l]) =>
              `<option value="${v}" ${Number(t.schedule_minutes) === v ? 'selected' : ''}>${l}</option>`).join('')}
          </select></div>
        <div class="field"><label>Notes</label><input name="notes" value="${esc(t.notes || '')}"></div>
        <div class="field span-2">
          <label class="check"><input type="checkbox" name="enabled" ${t.enabled ? 'checked' : ''}>
            <span>Enabled — scheduled runs happen and the target can be run by hand</span></label>
        </div>
      </div>`,
    footer: `
      <button class="btn" data-act="cancel" type="button">Cancel</button>
      <button class="btn btn-primary" data-act="save" type="button">${isEdit ? 'Save changes' : 'Create target'}</button>`,
    onMount(dialog, close) {
      const errorBox = dialog.querySelector('[data-error]');
      const input = dialog.querySelector('[name=value]');
      const preview = dialog.querySelector('[data-preview]');

      let timer = null;
      const runPreview = async () => {
        if (!input.value.trim()) return;
        try {
          const result = await api.post('/api/scan/targets/preview', { value: input.value });
          preview.innerHTML = `<b>${result.count}</b> address(es): ${result.sample.map(esc).join(', ')}${result.count > result.sample.length ? ` … ${esc(result.last)}` : ''}`;
        } catch (err) { preview.textContent = err.message; }
      };
      input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(runPreview, 350); });
      if (input.value) runPreview();

      dialog.querySelector('[data-act=cancel]').addEventListener('click', () => close(false));
      dialog.querySelector('[data-act=save]').addEventListener('click', async (event) => {
        const payload = collectScanForm(dialog);
        payload.name = dialog.querySelector('[name=name]').value.trim();
        payload.notes = dialog.querySelector('[name=notes]').value.trim();
        payload.schedule_minutes = Number(dialog.querySelector('[name=schedule_minutes]').value);
        payload.enabled = dialog.querySelector('[name=enabled]').checked;
        payload.kind = 'range';

        if (!payload.name) { errorBox.hidden = false; errorBox.textContent = 'Give the target a name.'; return; }
        event.target.disabled = true;
        try {
          if (isEdit) await api.put(`/api/scan/targets/${t.id}`, payload);
          else await api.post('/api/scan/targets', payload);
          toast(isEdit ? 'Target updated.' : `Target "${payload.name}" created.`);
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

async function credentialDialog(existing) {
  const isEdit = !!existing;
  const c = existing || { kind: 'windows', snmp_version: '2c' };

  const saved = await modal({
    title: isEdit ? `Edit ${c.name}` : 'Add a scan credential',
    subtitle: 'Stored encrypted, and never sent back to the browser.',
    body: `
      <div class="inline-error" data-error hidden></div>
      <div class="form-grid">
        <div class="field required"><label>Name</label>
          <input name="name" value="${esc(c.name || '')}" placeholder="Domain scan account"></div>
        <div class="field required"><label>Type</label>
          <select name="kind" ${isEdit ? 'disabled' : ''}>
            <option value="windows" ${c.kind === 'windows' ? 'selected' : ''}>Windows (WMI)</option>
            <option value="snmp"    ${c.kind === 'snmp' ? 'selected' : ''}>SNMP</option>
            <option value="ssh"     ${c.kind === 'ssh' ? 'selected' : ''}>SSH (Linux/macOS)</option>
          </select></div>
      </div>

      <div data-kind="windows" class="form-grid" ${c.kind === 'windows' ? '' : 'hidden'}>
        <div class="field"><label>Username</label>
          <input name="username" value="${esc(c.username || '')}" placeholder="CORP\\svc-scan" autocomplete="off"></div>
        <div class="field"><label>Password</label>
          <input name="password" type="password" autocomplete="new-password"
                 placeholder="${c.has_password ? 'Stored — leave blank to keep' : ''}"></div>
        <div class="field span-2"><span class="help">Needs local administrator rights on the target machines to read WMI. Leave both blank to scan as the account the portal itself runs as.</span></div>
      </div>

      <div data-kind="snmp" class="form-grid" ${c.kind === 'snmp' ? '' : 'hidden'}>
        <div class="field"><label>Community string</label>
          <input name="snmp_community" type="password" autocomplete="off"
                 placeholder="${c.has_community ? 'Stored — leave blank to keep' : 'public'}"></div>
        <div class="field"><label>Version</label>
          <select name="snmp_version">
            <option value="2c" ${c.snmp_version === '2c' ? 'selected' : ''}>v2c</option>
            <option value="1"  ${c.snmp_version === '1' ? 'selected' : ''}>v1</option>
          </select></div>
        <div class="field span-2"><span class="help">SNMP v3 is not supported. Devices set to v3-only will report as unreachable.</span></div>
      </div>

      <div data-kind="ssh" class="form-grid" ${c.kind === 'ssh' ? '' : 'hidden'}>
        <div class="field"><label>Username</label>
          <input name="username" value="${esc(c.username || '')}" placeholder="inventory" autocomplete="off"></div>
        <div class="field"><label>Port</label>
          <input name="port" type="number" value="${esc(c.port || 22)}"></div>
        <div class="field span-2"><label>Private key file</label>
          <input name="ssh_key_path" value="${esc(c.ssh_key_path || '')}" placeholder="C:\\ProgramData\\portal\\keys\\inventory_ed25519"></div>
        <div class="field span-2"><span class="help">Key authentication only — the ssh client cannot take a password without an interactive prompt. The key must have no passphrase.</span></div>
      </div>

      <div class="field"><label>Notes</label><input name="notes" value="${esc(c.notes || '')}"></div>`,
    footer: `
      <button class="btn" data-act="cancel" type="button">Cancel</button>
      <button class="btn btn-primary" data-act="save" type="button">${isEdit ? 'Save changes' : 'Add credential'}</button>`,
    onMount(dialog, close) {
      const errorBox = dialog.querySelector('[data-error]');
      const kindSelect = dialog.querySelector('[name=kind]');

      const showKind = () => {
        for (const block of $$('[data-kind]', dialog)) block.hidden = block.dataset.kind !== kindSelect.value;
      };
      kindSelect.addEventListener('change', showKind);

      dialog.querySelector('[data-act=cancel]').addEventListener('click', () => close(false));
      dialog.querySelector('[data-act=save]').addEventListener('click', async (event) => {
        const kind = kindSelect.value;
        const visible = dialog.querySelector(`[data-kind="${kind}"]`);
        const payload = {
          name: dialog.querySelector('[name=name]').value.trim(),
          notes: dialog.querySelector('[name=notes]').value.trim(),
          kind,
        };
        // Only read the fields belonging to the selected type - the others
        // are hidden duplicates and would overwrite with blanks.
        for (const field of $$('[name]', visible)) {
          if (field.value !== '') payload[field.name] = field.value;
        }

        if (!payload.name) { errorBox.hidden = false; errorBox.textContent = 'Give the credential a name.'; return; }
        event.target.disabled = true;
        try {
          if (isEdit) await api.put(`/api/scan/credentials/${c.id}`, payload);
          else await api.post('/api/scan/credentials', payload);
          toast(isEdit ? 'Credential updated.' : 'Credential added.');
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

/* --------------------------------------------------------- helpers --- */

function methodsField(selected = []) {
  const chosen = new Set(selected);
  return `
    <div class="field">
      <label>Scan methods</label>
      <div class="check-grid">
        ${Object.entries(METHOD_LABELS).map(([key, label]) => `
          <label class="check">
            <input type="checkbox" data-method="${key}" ${chosen.has(key) ? 'checked' : ''}>
            <span>${esc(label)}${key === 'discovery' ? '<span class="help" style="display:block">Finds live hosts and guesses what they are. Leave on unless you are scanning a known list.</span>' : ''}</span>
          </label>`).join('')}
      </div>
    </div>`;
}

function credentialsField(credentials, selected = []) {
  if (!credentials.length) {
    return '<div class="inline-note">No scan credentials are configured. Discovery and SNMP with the default community will still work; Windows and SSH inventory will not.</div>';
  }
  const chosen = new Set((selected || []).map(Number));
  return `
    <div class="field">
      <label>Credentials to try</label>
      <div class="check-grid">
        ${credentials.map((c) => `
          <label class="check">
            <input type="checkbox" data-credential="${c.id}" ${chosen.has(c.id) ? 'checked' : ''}>
            <span>${esc(c.name)} <span class="faint">· ${esc(METHOD_LABELS[c.kind] || c.kind)}</span></span>
          </label>`).join('')}
      </div>
      <span class="help">Each is tried in turn until one gets in.</span>
    </div>`;
}

/**
 * Active Directory cannot say who uses a machine, so this is the only
 * automatic way to fill the assignment register.
 */
function autoAssignField(checked) {
  return `
    <label class="check">
      <input type="checkbox" data-auto-assign ${checked ? 'checked' : ''}>
      <span>
        Record who is using each machine
        <span class="help" style="display:block">Creates an assignment from the logged-on account a Windows scan finds,
        when it matches a portal user and nobody already holds that machine. Existing assignments are never touched.</span>
      </span>
    </label>`;
}

function collectScanForm(dialog) {
  const autoAssign = dialog.querySelector('[data-auto-assign]');
  const value = dialog.querySelector('[name=value]');
  const location = dialog.querySelector('[name=location_id]');
  return {
    value: value ? value.value.trim() : '',
    location_id: location ? location.value || undefined : undefined,
    methods: $$('[data-method]', dialog).filter((c) => c.checked).map((c) => c.dataset.method),
    credential_ids: $$('[data-credential]', dialog).filter((c) => c.checked).map((c) => Number(c.dataset.credential)),
    auto_assign: !!(autoAssign && autoAssign.checked),
  };
}

function capabilityItem(label, available, note) {
  return `
    <div class="detail-item">
      <div class="k">${esc(label)}</div>
      <div class="v">${available ? '<span class="badge ok">Available</span>' : '<span class="badge warn">Not available</span>'}</div>
      <div class="small muted" style="margin-top:3px">${esc(note)}</div>
    </div>`;
}

function describeSchedule(minutes) {
  if (minutes % 10080 === 0) return `Every ${minutes / 10080} week(s)`;
  if (minutes % 1440 === 0) return `Every ${minutes / 1440} day(s)`;
  if (minutes % 60 === 0) return `Every ${minutes / 60} hour(s)`;
  return `Every ${minutes} minutes`;
}
