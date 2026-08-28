import { $, esc, val, fmtDateTime, relTime, toast, modal, statusBadge } from '../util.js';
import { api } from '../api.js';
import { store } from '../store.js';

export default {
  async render(root) {
    const [locations, runs] = await Promise.all([api.locations(), api.syncRuns('?limit=25')]);
    const syncable = locations.filter((l) => l.sync_enabled && l.active);

    root.innerHTML = `
      <div class="view-head">
        <div>
          <h1>Directory sync</h1>
          <div class="sub">Pull users and computers from each site's Active Directory. Values you have edited by hand are never overwritten.</div>
        </div>
        <div class="actions">
          ${store.isAdmin ? '<button class="btn" data-act="import">Import a JSON file</button>' : ''}
          ${store.isAdmin && syncable.length ? '<button class="btn btn-primary" data-act="sync-all">Sync every site</button>' : ''}
        </div>
      </div>

      ${store.isAdmin ? '' : '<div class="inline-note" style="margin-bottom:16px">Running a sync needs the administrator role. You can still review past runs below.</div>'}

      <div class="grid-3" style="margin-bottom:18px">
        ${locations.map((l) => `
          <div class="card">
            <div class="card-head">
              <div>
                <h2>${esc(l.name)}</h2>
                <div class="small muted">${esc(l.code)}</div>
              </div>
              <div class="actions">${l.sync_enabled
                ? '<span class="badge ok"><span class="dot"></span>Enabled</span>'
                : '<span class="badge">Off</span>'}</div>
            </div>
            <div class="card-body">
              <div class="detail-grid" style="gap:10px 16px">
                <div class="detail-item"><div class="k">Domain controller</div>
                  <div class="v small mono">${val(l.ad_server || l.ad_domain)}</div></div>
                <div class="detail-item"><div class="k">Last successful sync</div>
                  <div class="v small">${l.last_sync ? esc(relTime(l.last_sync)) : '<span class="faint">Never</span>'}</div></div>
              </div>
              <div class="row" style="margin-top:13px">
                ${store.isAdmin && l.sync_enabled
                  ? `<button class="btn btn-sm btn-primary" data-sync="${l.id}">Sync now</button>`
                  : ''}
                ${store.isAdmin ? `<button class="btn btn-sm" data-import="${l.id}">Import JSON</button>` : ''}
                <a class="btn btn-sm btn-ghost" href="#/locations">Settings</a>
              </div>
            </div>
          </div>`).join('')}
      </div>

      <div class="card" style="margin-bottom:18px">
        <div class="card-head"><h2>How synchronisation works</h2></div>
        <div class="card-body">
          <div class="detail-grid">
            <div class="detail-item">
              <div class="k">Directly from a domain controller</div>
              <div class="v small muted">The portal runs <span class="mono">scripts/Get-ADInventory.ps1</span> against the
              site's domain controller and imports the result. The portal server must be able to reach that DC.</div>
            </div>
            <div class="detail-item">
              <div class="k">From a file, for isolated sites</div>
              <div class="v small muted">Run the same script by hand at the remote site, then upload the JSON it produces
              with “Import JSON”. No network path between the sites is needed.</div>
            </div>
            <div class="detail-item">
              <div class="k">Your manual edits are safe</div>
              <div class="v small muted">Any field you change in the portal on an AD-sourced record is pinned and skipped
              by later syncs, until you unpin it on that record.</div>
            </div>
            <div class="detail-item">
              <div class="k">Nothing is ever deleted</div>
              <div class="v small muted">Objects that stop appearing in AD are reported, not removed — assignment history
              is never destroyed by a sync.</div>
            </div>
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-head"><h2>Recent sync runs</h2></div>
        <div class="card-body flush">
          ${runs.rows.length ? `
            <div class="table-wrap"><table class="data">
              <thead><tr>
                <th>Started</th><th>Location</th><th>Mode</th><th>Result</th>
                <th class="num">Users +/~</th><th class="num">Computers +/~</th><th>Details</th><th>By</th>
              </tr></thead>
              <tbody>
                ${runs.rows.map((r) => `
                  <tr>
                    <td class="nowrap small">${esc(fmtDateTime(r.started_at))}</td>
                    <td>${val(r.location_name)}</td>
                    <td class="small">${r.mode === 'json-import' ? 'File import' : 'AD query'}</td>
                    <td>${statusBadge(r.status)}</td>
                    <td class="num">${r.users_added} / ${r.users_updated}</td>
                    <td class="num">${r.computers_added} / ${r.computers_updated}</td>
                    <td class="small muted" style="max-width:360px">${esc(r.message || '')}</td>
                    <td class="small faint">${val(r.triggered_by)}</td>
                  </tr>`).join('')}
              </tbody>
            </table></div>`
          : '<div class="empty"><h3>No sync has run yet</h3><p>Configure a domain controller on a location, then press “Sync now”.</p></div>'}
        </div>
      </div>`;

    root.addEventListener('click', async (event) => {
      const one = event.target.closest('[data-sync]');
      if (one) return runSync({ location_id: Number(one.dataset.sync) });

      if (event.target.closest('[data-act=sync-all]')) return runSync({});

      const importOne = event.target.closest('[data-import]');
      if (importOne) return importDialog(Number(importOne.dataset.import));

      if (event.target.closest('[data-act=import]')) return importDialog(store.defaultLocationId());
    });
  },
};

async function runSync(body) {
  const options = await modal({
    title: body.location_id ? `Sync ${store.locationName(body.location_id)}` : 'Sync every enabled site',
    subtitle: 'The portal will query Active Directory and merge the results into the inventory.',
    body: `
      <label class="check">
        <input type="checkbox" id="auto-assign">
        <span>
          Create assignments from the AD <b>Managed By</b> attribute
          <span class="help" style="display:block">Only for computers that nobody currently holds — existing history is never touched.</span>
        </span>
      </label>
      <div class="inline-note">Large directories can take a minute or two. Keep this tab open while it runs.</div>`,
    footer: `
      <button class="btn" data-act="cancel" type="button">Cancel</button>
      <button class="btn btn-primary" data-act="go" type="button">Start sync</button>`,
    onMount(dialog, close) {
      dialog.querySelector('[data-act=cancel]').addEventListener('click', () => close(null));
      dialog.querySelector('[data-act=go]').addEventListener('click', () =>
        close({ autoAssign: dialog.querySelector('#auto-assign').checked }));
    },
  });
  if (!options) return;

  const progress = toast('Querying Active Directory…', 'info', 0);
  try {
    const result = await api.post('/api/admin/sync/run', { ...body, autoAssign: options.autoAssign });
    progress.remove();
    await showResult(result);
  } catch (err) {
    progress.remove();
    if (err.payload && err.payload.results) await showResult(err.payload);
    else toast(err.message, 'error', 12000);
  }
  window.dispatchEvent(new CustomEvent('portal:refresh'));
}

async function showResult(result) {
  await modal({
    title: result.failed ? 'Sync finished with problems' : 'Sync complete',
    subtitle: `${result.ran} site(s) processed, ${result.failed} failed.`,
    wide: true,
    body: result.results.map((r) => r.ok ? `
      <div class="card" style="box-shadow:none">
        <div class="card-body">
          <div class="row" style="gap:8px"><b>${esc(r.location)}</b><span class="badge ok">Success</span></div>
          <div class="detail-grid" style="margin-top:10px">
            <div class="detail-item"><div class="k">Users</div>
              <div class="v">${r.stats.users_added} added · ${r.stats.users_updated} updated · ${r.stats.users_unchanged} unchanged</div></div>
            <div class="detail-item"><div class="k">Computers</div>
              <div class="v">${r.stats.computers_added} added · ${r.stats.computers_updated} updated · ${r.stats.computers_unchanged} unchanged</div></div>
            ${r.stats.assignments_created ? `<div class="detail-item"><div class="k">Assignments created</div>
              <div class="v">${r.stats.assignments_created}</div></div>` : ''}
          </div>
          ${r.stats.warnings && r.stats.warnings.length
            ? `<div class="inline-note" style="margin-top:10px">${r.stats.warnings.map(esc).join('<br>')}</div>` : ''}
          ${r.stats.missing_computers && r.stats.missing_computers.length
            ? `<div class="small muted" style="margin-top:8px">Not returned this time: ${r.stats.missing_computers.slice(0, 15).map(esc).join(', ')}${r.stats.missing_computers.length > 15 ? '…' : ''}</div>` : ''}
        </div>
      </div>`
      : `<div class="inline-error"><b>${esc(r.location)}</b><br>${esc(r.error)}</div>`).join(''),
    footer: '<button class="btn btn-primary" data-act="ok" type="button">Done</button>',
    onMount(dialog, close) {
      dialog.querySelector('[data-act=ok]').addEventListener('click', () => close(true));
    },
  });
}

async function importDialog(preselected) {
  const chosen = await modal({
    title: 'Import an inventory file',
    subtitle: 'Upload the JSON produced by Get-ADInventory.ps1 at a remote site.',
    body: `
      <div class="inline-error" data-error hidden></div>
      <div class="field required">
        <label>Location this file belongs to</label>
        <select id="import-location">${store.locationOptions(preselected ?? store.defaultLocationId())}</select>
      </div>
      <div class="field required">
        <label>Inventory file</label>
        <input type="file" id="import-file" accept="application/json,.json">
        <span class="help">Produced by <span class="mono">scripts\\Get-ADInventory.ps1 -OutFile …</span></span>
      </div>
      <label class="check">
        <input type="checkbox" id="import-auto">
        <span>Create assignments from the AD <b>Managed By</b> attribute where a computer is unassigned</span>
      </label>
      <div id="import-preview" class="inline-note" hidden></div>`,
    footer: `
      <button class="btn" data-act="cancel" type="button">Cancel</button>
      <button class="btn btn-primary" data-act="go" type="button" disabled>Import</button>`,
    onMount(dialog, close) {
      const errorBox = dialog.querySelector('[data-error]');
      const preview = dialog.querySelector('#import-preview');
      const go = dialog.querySelector('[data-act=go]');
      let payload = null;

      dialog.querySelector('#import-file').addEventListener('change', async (event) => {
        errorBox.hidden = true;
        preview.hidden = true;
        go.disabled = true;
        payload = null;

        const file = event.target.files[0];
        if (!file) return;
        try {
          // Files written by Windows PowerShell carry a UTF-8 BOM, which
          // JSON.parse rejects.
          payload = JSON.parse((await file.text()).replace(/^﻿/, ''));
          const users = Array.isArray(payload.users) ? payload.users.length : (payload.users ? 1 : 0);
          const computers = Array.isArray(payload.computers) ? payload.computers.length : (payload.computers ? 1 : 0);
          preview.hidden = false;
          preview.innerHTML = `Ready to import <b>${users}</b> user(s) and <b>${computers}</b> computer(s)`
            + (payload.generated_at ? ` collected ${esc(payload.generated_at)}` : '')
            + (payload.server ? ` from <span class="mono">${esc(payload.server)}</span>` : '') + '.';
          go.disabled = !(users || computers);
        } catch (err) {
          errorBox.hidden = false;
          errorBox.textContent = `That file could not be read as JSON: ${err.message}`;
        }
      });

      dialog.querySelector('[data-act=cancel]').addEventListener('click', () => close(null));
      go.addEventListener('click', async () => {
        go.disabled = true;
        try {
          const result = await api.post('/api/admin/sync/import', {
            location_id: dialog.querySelector('#import-location').value,
            autoAssign: dialog.querySelector('#import-auto').checked,
            payload,
          });
          close(result);
        } catch (err) {
          errorBox.hidden = false;
          errorBox.textContent = err.message;
          go.disabled = false;
        }
      });
    },
  });

  if (!chosen) return;
  await showResult({ ran: 1, failed: 0, results: [{ ok: true, location: chosen.location, stats: chosen.stats }] });
  window.dispatchEvent(new CustomEvent('portal:refresh'));
}
