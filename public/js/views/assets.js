import {
  $, $$, esc, val, qs, fmtDate, fmtDateTime, relTime, fmtBytes, fmtUptime, fmtMhz,
  debounce, toast, statusBadge, sourceBadge, confirmDialog, emptyState, titleCase,
  modal, assetGlyph, assetTypeLabel,
} from '../util.js';
import { api, download } from '../api.js';
import { store } from '../store.js';
import {
  tableHead, pager, bindSort, assetDialog, assignDialog,
  endAssignmentDialog, timeline, ASSET_TYPES,
} from './shared.js';

const COLUMNS = [
  { label: 'Asset',       sort: 'name' },
  { label: 'Type',        sort: 'asset_type' },
  { label: 'Assigned to', sort: 'assigned_to' },
  { label: 'OS',          sort: 'os' },
  { label: 'CPU / RAM' },
  { label: 'Disk free',   sort: 'disk_free_bytes', cls: 'num' },
  { label: 'IP address',  sort: 'ip_address' },
  { label: 'Location',    sort: 'location_name' },
  { label: 'Last scan',   sort: 'last_scanned_at' },
  { label: '' },
];

const state = { page: 1, sort: { column: 'name', dir: 'asc' }, filters: {}, rows: [] };

const EMPTY_FILTERS = {
  q: '', category: '', asset_type: '', department: '', status: '',
  assigned: '', warranty: '', scanned: '', disk: '', source: '', os: '',
};

export default {
  async render(root, route) {
    // #/assets/42 is an old-style link; send it to the asset page.
    if (route.params[0]) { location.hash = `#/asset/${route.params[0]}`; return; }

    state.filters = {
      ...EMPTY_FILTERS,
      q: route.query.q ?? state.filters.q ?? '',
      category: route.query.category ?? state.filters.category ?? '',
      asset_type: route.query.asset_type || '',
      department: route.query.department || '',
      status: route.query.status || '',
      assigned: route.query.assigned || '',
      warranty: route.query.warranty || '',
      scanned: route.query.scanned || '',
      disk: route.query.disk || '',
      software: route.query.software || '',
    };
    if (Object.keys(route.query).length) state.page = 1;

    const facets = await api.get('/api/assets/facets');
    const typeCount = Object.fromEntries(facets.typeCounts.map((t) => [t.asset_type, t.n]));

    root.innerHTML = `
      <div class="view-head">
        <div>
          <h1>Assets</h1>
          <div class="sub">Everything on the network across all sites - computers, servers, printers and network kit.</div>
        </div>
        <div class="actions">
          <button class="btn" data-act="export">Export CSV</button>
          ${store.canEdit ? '<button class="btn btn-primary" data-act="add">＋ Add asset</button>' : ''}
        </div>
      </div>

      <div class="type-strip">
        ${categoryChip('', 'All assets', facets.typeCounts.reduce((s, t) => s + t.n, 0))}
        ${categoryChip('endpoints', '🖥️ Computers', ['windows', 'linux', 'mac', 'vm', 'mobile'].reduce((s, t) => s + (typeCount[t] || 0), 0))}
        ${categoryChip('network', '🔀 Network & printers', ['printer', 'switch', 'router', 'firewall', 'access_point', 'nas', 'ups', 'camera', 'ip_phone'].reduce((s, t) => s + (typeCount[t] || 0), 0))}
        ${facets.typeCounts.filter((t) => t.n > 0).map((t) =>
          `<button class="type-chip ${state.filters.asset_type === t.asset_type ? 'active' : ''}" data-type="${esc(t.asset_type)}">
             ${assetGlyph(t.asset_type)} ${esc(assetTypeLabel(t.asset_type))} <span class="n">${t.n}</span>
           </button>`).join('')}
      </div>

      <div class="card">
        <div class="filters">
          <div class="field grow">
            <label>Search</label>
            <input data-f="q" value="${esc(state.filters.q)}" placeholder="Name, serial, asset tag, IP, MAC, model, current user…">
          </div>
          <div class="field">
            <label>Department</label>
            <select data-f="department">
              <option value="">All departments</option>
              ${facets.departments.map((d) => `<option ${state.filters.department === d ? 'selected' : ''}>${esc(d)}</option>`).join('')}
            </select>
          </div>
          <div class="field">
            <label>Operating system</label>
            <select data-f="os">
              <option value="">Any OS</option>
              ${facets.operatingSystems.map((d) => `<option ${state.filters.os === d ? 'selected' : ''}>${esc(d)}</option>`).join('')}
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
            <label>Assignment</label>
            <select data-f="assigned">
              <option value="">Either</option>
              <option value="yes" ${state.filters.assigned === 'yes' ? 'selected' : ''}>In use</option>
              <option value="no"  ${state.filters.assigned === 'no' ? 'selected' : ''}>Unassigned</option>
            </select>
          </div>
          <div class="field">
            <label>Scan state</label>
            <select data-f="scanned">
              <option value="">Any</option>
              <option value="never"  ${state.filters.scanned === 'never' ? 'selected' : ''}>Never scanned</option>
              <option value="stale"  ${state.filters.scanned === 'stale' ? 'selected' : ''}>Not scanned in 30 days</option>
              <option value="failed" ${state.filters.scanned === 'failed' ? 'selected' : ''}>Last scan failed</option>
            </select>
          </div>
          <div class="field">
            <label>Health</label>
            <select data-f="disk">
              <option value="">Any</option>
              <option value="low" ${state.filters.disk === 'low' ? 'selected' : ''}>Disk under 10% free</option>
            </select>
          </div>
          <div class="field">
            <label>Warranty</label>
            <select data-f="warranty">
              <option value="">Any</option>
              <option value="expiring" ${state.filters.warranty === 'expiring' ? 'selected' : ''}>Expiring in 90 days</option>
              <option value="expired"  ${state.filters.warranty === 'expired' ? 'selected' : ''}>Expired</option>
            </select>
          </div>
          <div class="right"><button class="btn" data-act="clear">Clear</button></div>
        </div>
        ${state.filters.software ? `<div class="result-bar">
          Showing only assets with <b>${esc(state.filters.software)}</b> installed
          <span class="spacer"></span>
          <button class="btn btn-sm" data-act="clear-software">Remove filter</button></div>` : ''}
        <div id="assets-body"></div>
      </div>`;

    for (const field of $$('[data-f]', root)) {
      const handler = () => { state.filters[field.dataset.f] = field.value.trim(); state.page = 1; load(root); };
      field.addEventListener(field.tagName === 'SELECT' ? 'change' : 'input',
        field.tagName === 'SELECT' ? handler : debounce(handler, 300));
    }

    // A single delegated listener bound once. Re-rendering the whole view
    // from in here would bind a second one and fire every action twice.
    root.addEventListener('click', async (event) => {
      const chip = event.target.closest('[data-category]');
      if (chip) {
        state.filters.category = chip.dataset.category;
        state.filters.asset_type = '';
        state.page = 1;
        paintChips(root);
        load(root);
        return;
      }

      const typeChip = event.target.closest('[data-type]');
      if (typeChip) {
        state.filters.asset_type = state.filters.asset_type === typeChip.dataset.type ? '' : typeChip.dataset.type;
        state.filters.category = '';
        state.page = 1;
        paintChips(root);
        load(root);
        return;
      }

      if (event.target.closest('[data-act=add]')) {
        if (await assetDialog(null)) load(root, true);
        return;
      }
      if (event.target.closest('[data-act=export]')) {
        download(`/api/assets/export${qs(store.scoped(state.filters))}`);
        return;
      }
      if (event.target.closest('[data-act=clear]') || event.target.closest('[data-act=clear-software]')) {
        state.filters = { ...EMPTY_FILTERS };
        state.page = 1;
        for (const field of $$('[data-f]', root)) field.value = '';
        const banner = $('.result-bar', root);
        if (banner) banner.remove();
        paintChips(root);
        load(root);
        return;
      }

      const assign = event.target.closest('[data-assign]');
      if (assign) {
        event.stopPropagation();
        const asset = state.rows.find((r) => r.id === Number(assign.dataset.assign));
        if (await assignDialog({ asset })) load(root, true);
        return;
      }

      const release = event.target.closest('[data-release]');
      if (release) {
        event.stopPropagation();
        const asset = state.rows.find((r) => r.id === Number(release.dataset.release));
        const done = await endAssignmentDialog({
          id: asset.assignment_id, asset_name: asset.name,
          display_name: asset.assigned_to, username: asset.assigned_username,
          start_date: asset.assigned_since,
        });
        if (done) load(root, true);
        return;
      }

      const row = event.target.closest('[data-asset]');
      if (row) { location.hash = `#/asset/${row.dataset.asset}`; }
    });

    await load(root);
  },
};

function categoryChip(value, label, count) {
  const active = (state.filters.category || '') === value && !state.filters.asset_type;
  return `<button class="type-chip strong ${active ? 'active' : ''}" data-category="${value}">${label} <span class="n">${count}</span></button>`;
}

/** Reflect the current filters in the chip strip without re-rendering. */
function paintChips(root) {
  for (const chip of $$('[data-category]', root)) {
    chip.classList.toggle('active',
      (state.filters.category || '') === chip.dataset.category && !state.filters.asset_type);
  }
  for (const chip of $$('[data-type]', root)) {
    chip.classList.toggle('active', state.filters.asset_type === chip.dataset.type);
  }
}

async function load(root, refresh = false) {
  const body = $('#assets-body', root);
  body.innerHTML = '<div style="padding:16px"><div class="skeleton" style="height:200px"></div></div>';

  const result = await api.assets(qs(store.scoped({
    ...state.filters,
    page: state.page,
    sort: state.sort.column,
    dir: state.sort.dir,
    limit: 50,
  })));
  state.rows = result.rows;

  if (result.total === 0) {
    body.innerHTML = emptyState({
      title: 'No assets match',
      message: 'Adjust the filters, add one by hand, or run a network scan to discover what is out there.',
      action: store.isAdmin ? '<a class="btn btn-primary" href="#/scan">Go to scanning</a>' : '',
    });
    return;
  }

  body.innerHTML = `
    <div class="table-wrap">
      <table class="data">
        <thead>${tableHead(COLUMNS, state.sort)}</thead>
        <tbody>
          ${result.rows.map((c) => `
            <tr class="clickable" data-asset="${c.id}">
              <td>
                <div class="row" style="gap:8px;flex-wrap:nowrap">
                  <span class="type-glyph">${assetGlyph(c.asset_type)}</span>
                  <span class="row-stack" style="min-width:0">
                    <span class="primary-cell">${esc(c.name)}</span>
                    <span class="sub-cell trunc">${c.serial_number ? `S/N ${esc(c.serial_number)}` : (c.model ? esc(c.model) : '<span class="faint">—</span>')}</span>
                  </span>
                </div>
              </td>
              <td><span class="badge">${esc(assetTypeLabel(c.asset_type))}</span></td>
              <td>
                ${c.assigned_to
                  ? `<div class="row-stack">
                       <span class="primary-cell trunc">${esc(c.assigned_to)}</span>
                       <span class="sub-cell">since ${esc(fmtDate(c.assigned_since))}</span>
                     </div>`
                  : '<span class="faint">—</span>'}
              </td>
              <td class="trunc" style="max-width:190px">${val(c.os)}</td>
              <td class="small">
                ${c.cpu_cores || c.memory_bytes ? `
                  <div class="row-stack">
                    <span>${c.cpu_cores ? `${c.cpu_cores} cores` : ''}${c.cpu_logical && c.cpu_logical !== c.cpu_cores ? ` / ${c.cpu_logical}T` : ''}</span>
                    <span class="sub-cell">${esc(fmtBytes(c.memory_bytes))}</span>
                  </div>` : '<span class="faint">—</span>'}
              </td>
              <td class="num">${diskCell(c)}</td>
              <td class="mono small">${val(c.ip_address)}</td>
              <td><span class="pill-loc">${esc(c.location_code)}</span></td>
              <td class="small">${scanCell(c)}</td>
              <td class="actions">
                ${store.canEdit && isEndpoint(c.asset_type)
                  ? (c.assigned_to
                      ? `<button class="btn btn-sm" data-release="${c.id}">Release</button>`
                      : `<button class="btn btn-sm" data-assign="${c.id}">Assign</button>`)
                  : ''}
              </td>
            </tr>`).join('')}
        </tbody>
      </table>
    </div>`;

  body.appendChild(pager(result, (page) => { state.page = page; load(root); }));
  bindSort(body, state.sort, () => load(root));

  if (refresh) window.dispatchEvent(new CustomEvent('portal:refresh'));
}

const isEndpoint = (type) => ['windows', 'linux', 'mac', 'vm', 'mobile'].includes(type);

function diskCell(c) {
  if (!c.disk_total_bytes) return '<span class="faint">—</span>';
  const used = c.disk_used_percent ?? 0;
  const tone = used >= 90 ? 'danger' : (used >= 80 ? 'warn' : '');
  return `<div class="row-stack" style="align-items:flex-end">
    <span class="${tone ? `badge ${tone}` : ''}">${esc(fmtBytes(c.disk_free_bytes))}</span>
    <span class="sub-cell">of ${esc(fmtBytes(c.disk_total_bytes))}</span>
  </div>`;
}

function scanCell(c) {
  if (c.scan_status === 'failed') return `<span class="badge danger" title="${esc(c.scan_error || '')}">Failed</span>`;
  if (!c.last_scanned_at) return '<span class="badge">Never</span>';
  const stale = (Date.now() - new Date(c.last_scanned_at.replace(' ', 'T') + 'Z').getTime()) > 30 * 86400000;
  return `<span class="${stale ? 'badge warn' : 'faint'}">${esc(relTime(c.last_scanned_at))}</span>`;
}

/* ==================================================== detail panel ==== */

export async function openAsset(id, onChanged) {
  let asset;
  try {
    asset = await api.asset(id);
  } catch (err) {
    toast(err.message, 'error');
    return;
  }

  const current = asset.history.find((h) => h.is_active) || null;
  const closeRef = {};

  const tl = timeline(asset.history, {
    perspective: 'asset',
    assetName: asset.name,
    onAction: async (event) => {
      if (event.type === 'open-user') { closeRef.close(false); location.hash = `#/users/${event.id}`; }
      if (event.type === 'changed') { closeRef.close(true); await openAsset(id, onChanged); }
    },
  });

  const tabs = buildTabs(asset, current, tl);

  const changed = await modal({
    title: `${assetGlyph(asset.asset_type)}  ${asset.name}`,
    subtitle: [assetTypeLabel(asset.asset_type), asset.model, asset.location_name, asset.department].filter(Boolean).join(' · '),
    wide: true,
    body: `
      <div class="row" style="gap:7px">
        ${statusBadge(asset.status)} ${sourceBadge(asset.source)}
        <span class="pill-loc">${esc(asset.location_name)}</span>
        ${asset.scan_status === 'failed' ? `<span class="badge danger" title="${esc(asset.scan_error || '')}">Last scan failed</span>` : ''}
        ${asset.ad_enabled === 0 ? '<span class="badge warn">Disabled in AD</span>' : ''}
        ${asset.locked_fields.length
          ? `<span class="badge warn" title="${esc(asset.locked_fields.join(', '))}">${asset.locked_fields.length} field(s) pinned</span>` : ''}
        <span class="spacer" style="flex:1"></span>
        <span class="small faint">${asset.last_scanned_at ? `Scanned ${esc(relTime(asset.last_scanned_at))}` : 'Never scanned'}</span>
      </div>

      <div class="tabs" data-tabs>
        ${tabs.map((t, i) => `<button class="tab ${i === 0 ? 'active' : ''}" data-tab="${t.key}">${t.label}${t.count !== undefined ? ` <span class="faint">${t.count}</span>` : ''}</button>`).join('')}
      </div>
      <div data-panels>
        ${tabs.map((t, i) => `<div data-panel="${t.key}" ${i === 0 ? '' : 'hidden'}>${t.html}</div>`).join('')}
      </div>`,
    footer: `
      ${store.canEdit ? '<button class="btn btn-danger left" data-act="delete" type="button">Delete</button>' : ''}
      <button class="btn" data-act="close" type="button">Close</button>
      ${store.canEdit ? '<button class="btn" data-act="rescan" type="button">Scan now</button>' : ''}
      ${store.canEdit ? '<button class="btn" data-act="edit" type="button">Edit</button>' : ''}
      ${store.canEdit && isEndpoint(asset.asset_type)
        ? `<button class="btn btn-primary" data-act="assign" type="button">${current ? 'Reassign' : 'Assign'}</button>` : ''}`,
    onMount(root, close) {
      closeRef.close = close;
      const timelineHost = $('[data-panel=history]', root);
      if (timelineHost) tl.bind(timelineHost);

      $('[data-tabs]', root).addEventListener('click', (event) => {
        const tab = event.target.closest('[data-tab]');
        if (!tab) return;
        for (const t of $$('[data-tab]', root)) t.classList.toggle('active', t === tab);
        for (const panel of $$('[data-panel]', root)) panel.hidden = panel.dataset.panel !== tab.dataset.tab;
      });

      // Client-side filter over the installed-software table.
      const swFilter = $('.sw-filter', root);
      if (swFilter) {
        swFilter.addEventListener('input', () => {
          const term = swFilter.value.trim().toLowerCase();
          for (const tr of $$('[data-sw-row]', root)) {
            tr.hidden = term !== '' && !tr.dataset.swRow.includes(term);
          }
        });
      }

      root.addEventListener('click', async (event) => {
        const openUserBtn = event.target.closest('[data-open-user]');
        if (openUserBtn) { close(false); location.hash = `#/users/${openUserBtn.dataset.openUser}`; return; }

        const softwareLink = event.target.closest('[data-software]');
        if (softwareLink) { close(false); location.hash = `#/software?name=${encodeURIComponent(softwareLink.dataset.software)}`; return; }

        // Remove a title from this one machine.
        const removeBtn = event.target.closest('[data-uninstall]');
        if (removeBtn) {
          const { uninstallDialog } = await import('./deploy.js');
          const started = await uninstallDialog(removeBtn.dataset.uninstall, [asset.id]);
          if (started) close(true);
          return;
        }

        if (event.target.closest('[data-act=close]')) close(false);

        if (event.target.closest('[data-act=edit]')) {
          if (await assetDialog(asset)) { close(true); await openAsset(id, onChanged); }
        }

        if (event.target.closest('[data-act=assign]')) {
          if (await assignDialog({ asset })) { close(true); await openAsset(id, onChanged); }
        }

        if (event.target.closest('[data-act=rescan]')) {
          const button = event.target.closest('[data-act=rescan]');
          button.disabled = true;
          button.innerHTML = '<span class="spinner"></span> Scanning…';
          try {
            const result = await api.post(`/api/scan/asset/${asset.id}`);
            toast(`Scanned over ${result.method} in ${Math.round(result.duration_ms / 100) / 10}s.`);
            close(true);
            await openAsset(id, onChanged);
          } catch (err) {
            toast(err.message, 'error', 12000);
            button.disabled = false;
            button.textContent = 'Scan now';
          }
        }

        if (event.target.closest('[data-act=delete]')) {
          const ok = await confirmDialog({
            title: `Delete ${asset.name}?`,
            message: 'This removes the asset and everything scanned about it from the inventory.',
            detail: asset.history.length
              ? `It has ${asset.history.length} assignment record(s). Setting the status to "Retired" keeps that history available.`
              : 'It has no assignment history.',
            confirmLabel: 'Delete asset',
            danger: true,
          });
          if (!ok) return;
          try {
            await api.del(`/api/assets/${asset.id}`);
            toast('Asset deleted.', 'info');
            close(true);
          } catch (err) {
            if (err.status === 409 && err.message.includes('force=true')) {
              const force = await confirmDialog({
                title: 'Delete the history too?', message: err.message,
                confirmLabel: 'Delete asset and history', danger: true,
              });
              if (!force) return;
              await api.del(`/api/assets/${asset.id}?force=true`);
              toast('Asset and history deleted.', 'info');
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

/* ------------------------------------------------------------- tabs --- */

function buildTabs(asset, current, tl) {
  const tabs = [{ key: 'summary', label: 'Summary', html: summaryPanel(asset, current) }];

  if (asset.processors.length || asset.memory.length || asset.disks.length || asset.monitors.length) {
    tabs.push({ key: 'hardware', label: 'Hardware', html: hardwarePanel(asset) });
  }
  if (asset.software.length) {
    tabs.push({ key: 'software', label: 'Software', count: asset.software.length, html: softwarePanel(asset) });
  }
  if (asset.updates.length || asset.services.length || asset.shares.length || asset.local_users.length) {
    tabs.push({ key: 'windows', label: 'Windows', html: windowsPanel(asset) });
  }
  if (asset.network.length || asset.ports.length) {
    tabs.push({ key: 'network', label: 'Network', html: networkPanel(asset) });
  }
  if (asset.supplies.length) {
    tabs.push({ key: 'supplies', label: 'Consumables', count: asset.supplies.length, html: suppliesPanel(asset) });
  }
  tabs.push({ key: 'history', label: 'History', count: asset.history.length, html: `<div class="pad">${tl.html}</div>` });
  tabs.push({ key: 'scans', label: 'Scan log', html: scanLogPanel(asset) });

  return tabs;
}

function summaryPanel(asset, current) {
  const holder = current
    ? `<div class="row" style="justify-content:space-between">
         <div>
           <div class="k">Currently assigned to</div>
           <div style="font-size:16px;font-weight:650">
             <button class="link-btn" data-open-user="${current.user_id}" style="font-size:16px;font-weight:650">${esc(current.display_name || current.username)}</button>
           </div>
           <div class="muted small">${[current.user_title, current.user_department].filter(Boolean).map(esc).join(' · ')}
             ${current.user_title || current.user_department ? ' · ' : ''}since ${esc(fmtDate(current.start_date))} (${esc(current.days_held)} days)</div>
         </div>
       </div>`
    : (isEndpoint(asset.asset_type)
        ? '<div><div class="k">Assignment</div><div style="font-size:16px;font-weight:650">Not assigned</div><div class="muted small">This machine is available.</div></div>'
        : '<div><div class="k">Role</div><div style="font-size:16px;font-weight:650">Infrastructure</div><div class="muted small">Network equipment is not assigned to a person.</div></div>');

  return `<div class="pad">
    <div class="card" style="box-shadow:none;margin-bottom:14px"><div class="card-body">${holder}</div></div>

    <div class="detail-grid">
      ${item('Asset type', assetTypeLabel(asset.asset_type))}
      ${item('Form factor', asset.form_factor ? titleCase(asset.form_factor) : null)}
      ${item('Manufacturer', asset.manufacturer)}
      ${item('Model', asset.model)}
      ${item('Serial number', asset.serial_number, true)}
      ${item('Asset tag', asset.asset_tag, true)}
      ${item('Operating system', [asset.os, asset.os_version].filter(Boolean).join(' '))}
      ${item('OS build', asset.os_build, true)}
      ${item('Architecture', asset.os_architecture)}
      ${item('Domain', asset.domain || asset.workgroup)}
      ${item('DNS name', asset.fqdn || asset.dns_name, true)}
      ${item('IP address', asset.ip_address, true)}
      ${item('MAC address', asset.mac_address, true)}
      ${item('MAC vendor', asset.mac_vendor)}
      ${item('Last logged-on user', asset.logged_on_user
        ? asset.logged_on_user + (asset.logged_on_at ? `  (seen ${fmtDateTime(asset.logged_on_at)})` : '')
        : null)}
      ${item('Uptime', fmtUptime(asset.uptime_seconds))}
      ${item('Department', asset.department)}
      ${item('Room / desk', asset.room)}
      ${item('Purchased', asset.purchase_date ? fmtDate(asset.purchase_date) : null)}
      ${warrantyItem(asset)}
      ${item('First seen', asset.first_seen ? fmtDateTime(asset.first_seen) : null)}
      ${item('Last scanned', asset.last_scanned_at ? `${fmtDateTime(asset.last_scanned_at)} (${asset.scan_method || 'unknown'})` : null)}
      ${asset.snmp_descr ? item('SNMP description', asset.snmp_descr) : ''}
      ${asset.snmp_location ? item('SNMP location', asset.snmp_location) : ''}
      ${asset.snmp_contact ? item('SNMP contact', asset.snmp_contact) : ''}
    </div>

    ${asset.description || asset.notes ? `
      <div class="detail-grid" style="margin-top:14px">
        ${asset.description ? item('Description', asset.description) : ''}
        ${asset.notes ? item('Notes', asset.notes) : ''}
      </div>` : ''}

    ${asset.scan_error ? `<div class="inline-error" style="margin-top:14px"><b>Last scan failed:</b><br>${esc(asset.scan_error)}</div>` : ''}
  </div>`;
}

function hardwarePanel(asset) {
  return `<div class="pad">
    <div class="detail-grid" style="margin-bottom:16px">
      ${item('Processor', asset.cpu_name)}
      ${item('Cores / threads', asset.cpu_cores ? `${asset.cpu_cores} / ${asset.cpu_logical || asset.cpu_cores}` : null)}
      ${item('Clock speed', fmtMhz(asset.cpu_speed_mhz))}
      ${item('Installed memory', fmtBytes(asset.memory_bytes))}
      ${item('Memory slots', asset.memory_slots_total ? `${asset.memory_slots_used || 0} of ${asset.memory_slots_total} used` : null)}
      ${item('BIOS', [asset.bios_vendor, asset.bios_version].filter(Boolean).join(' '))}
      ${item('BIOS date', asset.bios_date ? fmtDate(asset.bios_date) : null)}
      ${item('TPM', asset.tpm_version)}
      ${item('Secure Boot', asset.secure_boot === null ? null : (asset.secure_boot ? 'Enabled' : 'Disabled'))}
      ${item('Virtual machine', asset.is_virtual === null ? null : (asset.is_virtual ? 'Yes' : 'No'))}
      ${item('System SKU', asset.system_sku, true)}
    </div>

    ${asset.disks.length ? section('Storage', table(
      ['Drive', 'Label', 'File system', 'Capacity', 'Free', 'Model'],
      asset.disks.map((d) => [
        d.drive || '', d.label || '', d.file_system || '',
        fmtBytes(d.size_bytes), diskFreeCell(d), d.model || '',
      ]), [3, 4], [4])) : ''}

    ${asset.processors.length ? section('Processors', table(
      ['Name', 'Cores', 'Threads', 'Speed', 'Socket'],
      asset.processors.map((c) => [c.name || '', c.cores ?? '', c.logical ?? '', fmtMhz(c.speed_mhz), c.socket || '']), [1, 2])) : ''}

    ${asset.memory.length ? section('Memory modules', table(
      ['Slot', 'Capacity', 'Speed', 'Type', 'Manufacturer', 'Part number'],
      asset.memory.map((m) => [
        m.slot || '', fmtBytes(m.capacity_bytes), m.speed_mhz ? `${m.speed_mhz} MHz` : '',
        m.memory_type || m.form_factor || '', m.manufacturer || '', m.part_number || '',
      ]), [1])) : ''}

    ${asset.video.length ? section('Graphics', table(
      ['Adapter', 'Memory', 'Driver', 'Resolution'],
      asset.video.map((v) => [v.name || '', fmtBytes(v.ram_bytes), v.driver_version || '', v.resolution || '']), [1])) : ''}

    ${asset.monitors.length ? section('Monitors', table(
      ['Manufacturer', 'Model', 'Serial number', 'Year'],
      asset.monitors.map((m) => [m.manufacturer || '', m.model || '', m.serial_number || '', m.year || '']))) : ''}
  </div>`;
}

function softwarePanel(asset) {
  return `<div class="pad">
    <div class="row" style="margin-bottom:10px">
      <input class="sw-filter" placeholder="Filter ${asset.software.length} installed titles…" style="max-width:340px">
      <span class="spacer" style="flex:1"></span>
      <span class="muted small">Click a title to see everywhere else it is installed</span>
    </div>
    <div class="table-wrap">
      <table class="data" data-sw-table>
        <thead><tr><th>Software</th><th>Version</th><th>Publisher</th><th>Installed</th><th class="num">Size</th><th></th></tr></thead>
        <tbody>
          ${asset.software.map((s) => `
            <tr data-sw-row="${esc((s.name || '').toLowerCase())} ${esc((s.publisher || '').toLowerCase())}">
              <td><button class="link-btn" data-software="${esc(s.name)}">${esc(s.name)}</button></td>
              <td class="mono small">${val(s.version)}</td>
              <td class="small trunc">${val(s.publisher)}</td>
              <td class="small">${s.install_date ? esc(fmtDate(s.install_date)) : '<span class="faint">—</span>'}</td>
              <td class="num small">${esc(fmtBytes(s.size_bytes)) || '<span class="faint">—</span>'}</td>
              <td class="actions">
                ${store.isAdmin
                  ? (s.product_code || s.uninstall_string || s.quiet_uninstall_string
                      ? `<button class="btn btn-sm btn-danger" data-uninstall="${esc(s.name)}">Uninstall</button>`
                      : '<span class="faint small" title="No uninstall command was recorded for this title. Re-scan the machine.">—</span>')
                  : ''}
              </td>
            </tr>`).join('')}
        </tbody>
      </table>
    </div>
  </div>`;
}

function windowsPanel(asset) {
  return `<div class="pad">
    ${asset.updates.length ? section(`Installed updates (${asset.updates.length})`, table(
      ['Hotfix', 'Description', 'Installed on'],
      asset.updates.map((u) => [u.hotfix_id || '', u.description || '', u.installed_on ? fmtDate(u.installed_on) : '']))) : ''}

    ${asset.services.length ? section(`Services (${asset.services.length})`, table(
      ['Service', 'State', 'Startup', 'Account'],
      asset.services.map((s) => [
        s.display_name || s.name || '',
        s.state === 'Running' ? '<span class="badge ok">Running</span>' : `<span class="badge">${esc(s.state || '')}</span>`,
        s.start_mode || '', s.account || '',
      ]), [], [1])) : ''}

    ${asset.shares.length ? section('Shares', table(
      ['Name', 'Path', 'Description'],
      asset.shares.map((s) => [s.name || '', s.path || '', s.description || '']))) : ''}

    ${asset.local_users.length ? section('Local accounts', table(
      ['Name', 'Full name', 'Disabled'],
      asset.local_users.map((u) => [u.name || '', u.full_name || '', u.disabled ? 'Yes' : 'No']))) : ''}
  </div>`;
}

function networkPanel(asset) {
  return `<div class="pad">
    ${asset.network.length ? section('Network adapters', table(
      ['Adapter', 'MAC address', 'IP address', 'Gateway', 'DNS', 'DHCP'],
      asset.network.map((n) => [
        n.name || '', n.mac_address || '', n.ip_addresses || '',
        n.gateway || '', n.dns_servers || '', n.dhcp_enabled ? 'Yes' : 'No',
      ]), [], [])) : ''}

    ${asset.ports.length ? section('Open TCP ports', `
      <div class="row" style="gap:6px">
        ${asset.ports.map((p) => `<span class="badge info">${p.port}${p.service ? ` · ${esc(p.service)}` : ''}</span>`).join('')}
      </div>`) : ''}
  </div>`;
}

function suppliesPanel(asset) {
  const colours = {
    black: '#3b3b3b', cyan: '#00b7eb', magenta: '#d6009a', yellow: '#f4c000',
    drum: '#7a5cc6', waste: '#8a8a8a', fuser: '#c96f2a', other: '#6b7c93',
  };
  return `<div class="pad">
    <div class="supply-grid">
      ${asset.supplies.map((s) => {
        const pct = s.percent === null || s.percent === undefined ? null : s.percent;
        const tone = pct === null ? '' : (pct <= 10 ? 'danger' : (pct <= 25 ? 'warn' : ''));
        return `
        <div class="supply">
          <div class="row" style="justify-content:space-between">
            <span class="small" style="font-weight:600">${esc(s.name)}</span>
            <span class="${tone ? `badge ${tone}` : 'small muted'}">${pct === null ? 'Unknown' : `${pct}%`}</span>
          </div>
          <div class="supply-bar">
            <i style="width:${pct === null ? 0 : pct}%;background:${colours[s.colour] || colours.other}"></i>
          </div>
          <div class="small faint">${esc(titleCase(s.colour || 'other'))}${s.max_capacity ? ` · capacity ${s.max_capacity}` : ''}</div>
        </div>`;
      }).join('')}
    </div>
  </div>`;
}

function scanLogPanel(asset) {
  if (!asset.scan_log.length) {
    return '<div class="pad"><p class="muted" style="margin:0">This asset has not been touched by a scan run yet.</p></div>';
  }
  return `<div class="pad">${table(
    ['When', 'Run', 'Method', 'Result', 'Message', 'Took'],
    asset.scan_log.map((l) => [
      fmtDateTime(l.ts), l.target_name || '', l.method || '',
      l.status === 'ok' ? '<span class="badge ok">OK</span>' : '<span class="badge danger">Failed</span>',
      l.message || '', l.duration_ms ? `${Math.round(l.duration_ms / 100) / 10}s` : '',
    ]), [], [3])
  }</div>`;
}

/* ---------------------------------------------------------- helpers --- */

function item(label, value, mono = false) {
  return `
    <div class="detail-item">
      <div class="k">${esc(label)}</div>
      <div class="v ${mono ? 'mono' : ''} ${value ? '' : 'empty-v'}">${value ? esc(value) : '—'}</div>
    </div>`;
}

function warrantyItem(asset) {
  if (!asset.warranty_expiry) return item('Warranty expires', null);
  const expired = asset.warranty_expiry < new Date().toISOString().slice(0, 10);
  return `
    <div class="detail-item">
      <div class="k">Warranty expires</div>
      <div class="v">${expired
        ? `<span class="badge danger">${esc(fmtDate(asset.warranty_expiry))} · expired</span>`
        : esc(fmtDate(asset.warranty_expiry))}</div>
    </div>`;
}

/** Returns markup, so its column must be listed as raw in the table() call. */
function diskFreeCell(d) {
  if (!d.size_bytes || d.free_bytes === null || d.free_bytes === undefined) return fmtBytes(d.free_bytes) || '';
  const percent = Math.round((d.free_bytes / d.size_bytes) * 100);
  const tone = percent <= 10 ? 'danger' : (percent <= 20 ? 'warn' : '');
  const text = `${fmtBytes(d.free_bytes)} (${percent}%)`;
  return tone ? `<span class="badge ${tone}">${text}</span>` : text;
}

function section(title, inner) {
  return `<div class="sub-section"><h3>${esc(title)}</h3>${inner}</div>`;
}

/**
 * Build a table. `numeric` lists right-aligned column indexes; `raw` lists
 * columns whose cells are already markup. Everything else is escaped - the
 * caller has to opt a column in, so scanned data can never inject HTML.
 */
function table(headers, rows, numeric = [], raw = []) {
  if (!rows.length) return '<p class="muted small" style="margin:0">Nothing recorded.</p>';
  const allowRaw = new Set(raw);
  return `<div class="table-wrap"><table class="data">
    <thead><tr>${headers.map((h, i) => `<th class="${numeric.includes(i) ? 'num' : ''}">${esc(h)}</th>`).join('')}</tr></thead>
    <tbody>${rows.map((r) => `<tr>${r.map((cell, i) => `
      <td class="${numeric.includes(i) ? 'num' : ''} small">${
        cell === '' || cell === null || cell === undefined
          ? '<span class="faint">—</span>'
          : (allowRaw.has(i) ? cell : esc(cell))}</td>`).join('')}</tr>`).join('')}</tbody>
  </table></div>`;
}
