import {
  $, $$, esc, val, fmtDateTime, relTime, toast, modal, confirmDialog, statusBadge,
} from '../util.js';
import { api } from '../api.js';
import { store } from '../store.js';

export default {
  async render(root) {
    const [agents, tokens] = await Promise.all([
      api.get('/api/agents?limit=200'),
      store.isAdmin ? api.get('/api/agents/tokens/list') : Promise.resolve([]),
    ]);

    const stale = agents.rows.filter((a) => a.stale && a.status === 'active').length;

    root.innerHTML = `
      <div class="view-head">
        <div>
          <h1>Agents</h1>
          <div class="sub">Machines that report in by themselves, for anything the portal cannot reach.</div>
        </div>
        <div class="actions">
          ${store.isAdmin ? '<button class="btn btn-primary" data-act="new-token">＋ Install an agent</button>' : ''}
        </div>
      </div>

      <div class="inline-note" style="margin-bottom:16px">
        <b>When to use an agent.</b> The network scanner needs a route to the machine and WinRM or WMI open.
        An agent needs neither — it scans itself and posts the result out to the portal, so it covers laptops
        that are rarely in the office, machines with remote management switched off, and sites with no path back here.
        It runs as a scheduled task, opens no inbound port, and adds no firewall rule.
      </div>

      <div class="stat-grid">
        <div class="stat"><span class="label">Agents</span><span class="value">${agents.total}</span>
          <span class="foot">${agents.rows.filter((a) => a.status === 'active').length} active</span></div>
        <div class="stat"><span class="label">Not reporting</span><span class="value">${stale}</span>
          <span class="foot">Overdue by more than three intervals</span></div>
        <div class="stat"><span class="label">Enrolment tokens</span><span class="value">${tokens.filter((t) => t.active).length}</span>
          <span class="foot">${tokens.length} in total</span></div>
      </div>

      <div class="card" style="margin-bottom:18px">
        <div class="card-head"><h2>Installed agents</h2></div>
        <div class="card-body flush">
          ${agents.rows.length ? `
          <div class="table-wrap"><table class="data">
            <thead><tr>
              <th>Machine</th><th>Asset</th><th>Version</th><th>Location</th>
              <th>Interval</th><th>Last check-in</th><th class="num">Check-ins</th><th>State</th><th></th>
            </tr></thead>
            <tbody>
              ${agents.rows.map((a) => `
                <tr>
                  <td>
                    <div class="row-stack">
                      <span class="primary-cell">${esc(a.hostname)}</span>
                      <span class="sub-cell">${val(a.os)}</span>
                    </div>
                  </td>
                  <td>${a.asset_id
                    ? `<a href="#/asset/${a.asset_id}">${esc(a.asset_name || 'View')}</a>`
                    : '<span class="faint">—</span>'}</td>
                  <td class="mono small">${val(a.version)}</td>
                  <td>${a.location_code ? `<span class="pill-loc">${esc(a.location_code)}</span>` : '<span class="faint">—</span>'}</td>
                  <td class="small">${a.interval_minutes} min</td>
                  <td class="small">${a.last_checkin
                    ? `${esc(relTime(a.last_checkin))}${a.stale ? ' <span class="badge warn">overdue</span>' : ''}`
                    : '<span class="badge warn">never</span>'}</td>
                  <td class="num">${a.checkin_count}</td>
                  <td>${a.status === 'revoked'
                    ? '<span class="badge danger">Revoked</span>'
                    : '<span class="badge ok"><span class="dot"></span>Active</span>'}</td>
                  <td class="actions">
                    ${store.isAdmin ? `<button class="btn btn-sm" data-edit="${a.id}">Settings</button>` : ''}
                    ${store.isAdmin && a.status !== 'revoked' ? `<button class="btn btn-sm btn-danger" data-revoke="${a.id}">Revoke</button>` : ''}
                    ${store.isAdmin ? `<button class="btn btn-sm btn-ghost" data-del="${a.id}">Delete</button>` : ''}
                  </td>
                </tr>`).join('')}
            </tbody>
          </table></div>`
          : `<div class="empty">
               <h3>No agents installed</h3>
               <p>Create an enrolment token, then run the one-line installer on any machine you want reporting in.</p>
               ${store.isAdmin ? '<button class="btn btn-primary" data-act="new-token">＋ Install an agent</button>' : ''}
             </div>`}
        </div>
      </div>

      ${store.isAdmin ? `
      <div class="card">
        <div class="card-head">
          <h2>Enrolment tokens</h2>
          <div class="actions"><button class="btn btn-sm" data-act="new-token">＋ New token</button></div>
        </div>
        <div class="card-body flush">
          ${tokens.length ? `
          <div class="table-wrap"><table class="data">
            <thead><tr><th>Label</th><th>Location</th><th class="num">Used</th><th>Expires</th><th>State</th><th></th></tr></thead>
            <tbody>
              ${tokens.map((t) => `
                <tr>
                  <td class="primary-cell">${esc(t.label || 'Untitled')}</td>
                  <td>${t.location_code ? `<span class="pill-loc">${esc(t.location_code)}</span>` : '<span class="faint">First active site</span>'}</td>
                  <td class="num">${t.uses}${t.max_uses ? ` / ${t.max_uses}` : ''}</td>
                  <td class="small">${t.expires_at ? esc(fmtDateTime(t.expires_at)) : '<span class="faint">Never</span>'}</td>
                  <td>${t.active ? '<span class="badge ok">Active</span>' : '<span class="badge">Revoked</span>'}</td>
                  <td class="actions">
                    ${t.active ? `<button class="btn btn-sm btn-primary" data-install="${t.id}">Install command</button>` : ''}
                    ${t.active ? `<button class="btn btn-sm btn-danger" data-revoke-token="${t.id}">Revoke</button>` : ''}
                  </td>
                </tr>`).join('')}
            </tbody>
          </table></div>`
          : '<div class="empty"><p>No enrolment tokens yet.</p></div>'}
        </div>
      </div>` : ''}`;

    root.addEventListener('click', async (event) => {
      if (event.target.closest('[data-act=new-token]')) { if (await tokenDialog()) refresh(); return; }

      const install = event.target.closest('[data-install]');
      if (install) { await installDialog(install.dataset.install); return; }

      const revokeToken = event.target.closest('[data-revoke-token]');
      if (revokeToken) {
        const ok = await confirmDialog({
          title: 'Revoke this enrolment token?',
          message: 'No new machine will be able to enrol with it.',
          detail: 'Agents already installed keep reporting normally.',
          confirmLabel: 'Revoke token', danger: true,
        });
        if (!ok) return;
        await api.del(`/api/agents/tokens/${revokeToken.dataset.revokeToken}`);
        toast('Token revoked.', 'info');
        refresh();
        return;
      }

      const edit = event.target.closest('[data-edit]');
      if (edit) {
        const agent = agents.rows.find((a) => a.id === Number(edit.dataset.edit));
        if (await agentDialog(agent)) refresh();
        return;
      }

      const revoke = event.target.closest('[data-revoke]');
      if (revoke) {
        const agent = agents.rows.find((a) => a.id === Number(revoke.dataset.revoke));
        const ok = await confirmDialog({
          title: `Revoke the agent on ${agent.hostname}?`,
          message: 'It will be refused the next time it checks in.',
          detail: 'The machine keeps trying until the agent is uninstalled there. Its asset record and history are kept.',
          confirmLabel: 'Revoke agent', danger: true,
        });
        if (!ok) return;
        await api.put(`/api/agents/${agent.id}`, { status: 'revoked' });
        toast('Agent revoked.', 'info');
        refresh();
        return;
      }

      const del = event.target.closest('[data-del]');
      if (del) {
        const agent = agents.rows.find((a) => a.id === Number(del.dataset.del));
        const ok = await confirmDialog({
          title: `Delete the agent record for ${agent.hostname}?`,
          message: 'The portal forgets this agent entirely.',
          detail: 'Uninstall it on the machine too, or it will keep trying to report and failing.',
          confirmLabel: 'Delete', danger: true,
        });
        if (!ok) return;
        const result = await api.del(`/api/agents/${agent.id}`);
        toast(result.note || 'Agent deleted.', 'info', 9000);
        refresh();
      }
    });
  },
};

function refresh() {
  window.dispatchEvent(new CustomEvent('portal:refresh'));
}

async function tokenDialog() {
  const created = await modal({
    title: 'New enrolment token',
    subtitle: 'A machine swaps this for its own key the first time it reports in.',
    body: `
      <div class="inline-error" data-error hidden></div>
      <div class="form-grid">
        <div class="field required"><label>Label</label>
          <input name="label" value="Agent enrolment" placeholder="Laptops, Branch One…"></div>
        <div class="field"><label>File machines under</label>
          <select name="location_id">${store.locationOptions(store.defaultLocationId())}</select></div>
        <div class="field"><label>Maximum uses</label>
          <input name="max_uses" type="number" min="1" placeholder="Leave blank for unlimited">
          <span class="help">A token for one machine should be limited to one use.</span></div>
        <div class="field"><label>Expires</label><input name="expires_at" type="date"></div>
      </div>`,
    footer: `<button class="btn" data-act="cancel" type="button">Cancel</button>
             <button class="btn btn-primary" data-act="save" type="button">Create token</button>`,
    onMount(dialog, close) {
      dialog.querySelector('[data-act=cancel]').addEventListener('click', () => close(null));
      dialog.querySelector('[data-act=save]').addEventListener('click', async (event) => {
        event.target.disabled = true;
        try {
          const payload = {
            label: dialog.querySelector('[name=label]').value.trim(),
            location_id: dialog.querySelector('[name=location_id]').value || null,
            max_uses: dialog.querySelector('[name=max_uses]').value || null,
            expires_at: dialog.querySelector('[name=expires_at]').value || null,
          };
          close(await api.post('/api/agents/tokens', payload));
        } catch (err) {
          const box = dialog.querySelector('[data-error]');
          box.hidden = false; box.textContent = err.message;
          event.target.disabled = false;
        }
      });
    },
  });

  if (created) await installDialog(created.id);
  return !!created;
}

async function installDialog(tokenId) {
  const info = await api.get(`/api/agents/tokens/${tokenId}/install`);

  await modal({
    title: 'Install the agent',
    subtitle: 'Download the installer and run it on the machine.',
    wide: true,
    body: `
      ${info.installer_available ? `
        <div class="install-hero">
          <div class="row" style="gap:14px;align-items:flex-start">
            <span class="hero-glyph">⤓</span>
            <div style="flex:1;min-width:0">
              <h3 style="margin:0 0 4px">Download the installer</h3>
              <p class="small muted" style="margin:0 0 12px">
                A single <span class="mono">.exe</span> with your portal address and this token already built in.
                Copy it to the machine, right-click, <b>Run as administrator</b> — nothing else to type.
                It enrols, installs itself, scans, and the machine appears here within a minute.
              </p>
              <div class="row">
                <button class="btn btn-primary" data-download>⤓ Download ITAssetAgent-Setup.exe</button>
                <span class="small faint" data-build-note></span>
              </div>
            </div>
          </div>
        </div>`
        : `<div class="inline-error">
             <b>The .exe cannot be built on this portal server.</b> ${esc(info.installer_reason || '')}
             Use the PowerShell command below instead — it does exactly the same thing.
           </div>`}

      <div class="inline-note">
        The installer registers a scheduled task running as SYSTEM. It needs local administrator rights,
        and the machine must be able to reach <span class="mono">${esc(info.server)}</span> over HTTP.
      </div>

      <details class="sub-section" style="margin-top:16px">
        <summary style="cursor:pointer;font-weight:650;font-size:13px">Rather use PowerShell? (for scripted or Group Policy rollout)</summary>
        <div style="margin-top:12px">
          <div class="field">
            <label>Install command</label>
            <pre class="cmd-output" id="cmd">${esc(info.command)}</pre>
            <div class="row" style="margin-top:8px">
              <button class="btn btn-sm btn-primary" data-copy="cmd">Copy command</button>
              <a class="btn btn-sm" href="${esc(info.download_url)}" target="_blank" rel="noopener">View the script first</a>
            </div>
            <span class="help">This downloads the script, then runs it — so you can read it before it runs.</span>
          </div>

          <div class="field">
            <label>Shorter version</label>
            <pre class="cmd-output" id="short">${esc(info.one_liner)}</pre>
            <div class="row" style="margin-top:8px">
              <button class="btn btn-sm" data-copy="short">Copy</button>
            </div>
          </div>

          <div class="field">
            <label>Silent, for Group Policy or an RMM</label>
            <pre class="cmd-output" id="silent">ITAssetAgent-Setup.exe --install --silent</pre>
            <div class="row" style="margin-top:8px">
              <button class="btn btn-sm" data-copy="silent">Copy</button>
            </div>
            <span class="help">The downloaded .exe accepts this too — no dialogs, exit code 0 on success.</span>
          </div>
        </div>
      </details>

      <div class="sub-section">
        <h3>Afterwards</h3>
        <ul class="small muted" style="margin:0;padding-left:18px;line-height:1.7">
          <li>The first check-in happens straight away; the machine appears here within a minute or two.</li>
          <li>It then reports on its interval, and again at every startup.</li>
          <li>Logs are at <span class="mono">C:\\Program Files\\ITAssetAgent\\agent.log</span> on the machine.</li>
          <li>Check it any time with <span class="mono">ITAssetAgent.exe --status</span>.</li>
          <li>To remove it: <span class="mono">"C:\\Program Files\\ITAssetAgent\\ITAssetAgent.exe" --uninstall</span>
            — or <span class="mono">install-agent.ps1 -Uninstall</span> if you used the PowerShell route.</li>
        </ul>
      </div>

      <div class="inline-note">
        <b>If the portal is only on http://</b> the agent key travels in clear over your network.
        Put the portal behind HTTPS before using agents outside a trusted LAN.
      </div>`,
    footer: '<button class="btn btn-primary" data-act="ok" type="button">Done</button>',
    onMount(dialog, close) {
      dialog.querySelector('[data-act=ok]').addEventListener('click', () => close(true));

      const downloadBtn = dialog.querySelector('[data-download]');
      if (downloadBtn) {
        const note = dialog.querySelector('[data-build-note]');
        downloadBtn.addEventListener('click', async () => {
          downloadBtn.disabled = true;
          downloadBtn.innerHTML = '<span class="spinner"></span> Building…';
          note.textContent = 'The portal compiles it the first time; afterwards it is instant.';
          try {
            // Fetched rather than linked so a build failure surfaces as a
            // readable message instead of a broken download.
            const res = await fetch(info.installer_url, { credentials: 'same-origin' });
            if (!res.ok) {
              let message = `Build failed (${res.status})`;
              try { message = (await res.json()).error || message; } catch { /* keep default */ }
              throw new Error(message);
            }
            const blob = await res.blob();
            const url = URL.createObjectURL(blob);
            const link = document.createElement('a');
            link.href = url;
            link.download = 'ITAssetAgent-Setup.exe';
            document.body.appendChild(link);
            link.click();
            link.remove();
            setTimeout(() => URL.revokeObjectURL(url), 30000);

            note.textContent = `Downloaded — ${Math.round(blob.size / 1024)} KB.`;
            toast('Installer downloaded. Run it as administrator on the machine.');
          } catch (err) {
            note.textContent = '';
            toast(err.message, 'error', 14000);
          } finally {
            downloadBtn.disabled = false;
            downloadBtn.innerHTML = '⤓ Download ITAssetAgent-Setup.exe';
          }
        });
      }

      dialog.addEventListener('click', (event) => {
        const copy = event.target.closest('[data-copy]');
        if (!copy) return;
        const text = dialog.querySelector(`#${copy.dataset.copy}`).textContent;
        navigator.clipboard.writeText(text).then(
          () => toast('Copied to the clipboard.'),
          () => toast('Could not copy — select the text and copy it by hand.', 'error')
        );
      });
    },
  });
}

async function agentDialog(agent) {
  const saved = await modal({
    title: `Agent on ${agent.hostname}`,
    subtitle: agent.last_checkin ? `Last reported ${relTime(agent.last_checkin)}` : 'Has never reported',
    body: `
      <div class="inline-error" data-error hidden></div>
      <div class="detail-grid" style="margin-bottom:14px">
        <div class="detail-item"><div class="k">Version</div><div class="v">${val(agent.version)}</div></div>
        <div class="detail-item"><div class="k">Operating system</div><div class="v">${val(agent.os)}</div></div>
        <div class="detail-item"><div class="k">Last address</div><div class="v mono">${val(agent.ip_address)}</div></div>
        <div class="detail-item"><div class="k">Check-ins</div><div class="v">${agent.checkin_count}</div></div>
        <div class="detail-item span-2"><div class="k">Last result</div><div class="v small">${val(agent.last_result)}</div></div>
      </div>
      <div class="form-grid">
        <div class="field"><label>Report every</label>
          <select name="interval_minutes">
            ${[[30, '30 minutes'], [60, 'Hour'], [240, '4 hours'], [720, '12 hours'], [1440, 'Day']].map(([v, l]) =>
              `<option value="${v}" ${agent.interval_minutes === v ? 'selected' : ''}>${l}</option>`).join('')}
          </select>
          <span class="help">The agent adopts this on its next check-in.</span></div>
        <div class="field"><label>Location</label>
          <select name="location_id">${store.locationOptions(agent.location_id, { includeBlank: true, blankLabel: 'First active site' })}</select></div>
        <div class="field span-2"><label>Notes</label><input name="notes" value="${esc(agent.notes || '')}"></div>
      </div>`,
    footer: `<button class="btn" data-act="cancel" type="button">Cancel</button>
             <button class="btn btn-primary" data-act="save" type="button">Save</button>`,
    onMount(dialog, close) {
      dialog.querySelector('[data-act=cancel]').addEventListener('click', () => close(false));
      dialog.querySelector('[data-act=save]').addEventListener('click', async (event) => {
        event.target.disabled = true;
        try {
          await api.put(`/api/agents/${agent.id}`, {
            interval_minutes: Number(dialog.querySelector('[name=interval_minutes]').value),
            location_id: dialog.querySelector('[name=location_id]').value || null,
            notes: dialog.querySelector('[name=notes]').value.trim(),
          });
          toast('Agent updated.');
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
