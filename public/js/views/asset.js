// The asset page: one machine, its own URL, a category down the left.

import {
  $, $$, esc, val, fmtDate, fmtDateTime, relTime, fmtBytes, fmtUptime, fmtMhz,
  toast, modal, confirmDialog, statusBadge, sourceBadge, titleCase,
  assetGlyph, assetTypeLabel, formData,
} from '../util.js';
import { api, download } from '../api.js';
import { store } from '../store.js';
import { assetDialog, assignDialog, endAssignmentDialog, timeline } from './shared.js';

let current = null;      // the asset currently on screen

export default {
  async render(root, route) {
    const id = route.params[0];
    if (!id) { location.hash = '#/assets'; return; }

    let asset;
    try {
      asset = await api.asset(id);
    } catch (err) {
      root.innerHTML = `<div class="card"><div class="card-body">
        <div class="inline-error">${esc(err.message)}</div>
        <p style="margin-top:12px"><a class="btn" href="#/assets">Back to assets</a></p>
      </div></div>`;
      return;
    }
    current = asset;

    const options = await api.get(`/api/actions/${id}/options`).catch(() => null);
    const holder = asset.history.find((h) => h.is_active) || null;
    const sections = buildSections(asset);
    const active = sections.find((s) => s.key === (route.query.tab || 'summary')) || sections[0];

    root.innerHTML = `
      <div class="asset-head">
        <div class="row" style="gap:12px;align-items:flex-start">
          <span class="asset-glyph">${assetGlyph(asset.asset_type)}</span>
          <div style="min-width:0">
            <div class="row" style="gap:9px">
              <h1>${esc(asset.name)}</h1>
              ${statusBadge(asset.status)}
              ${sourceBadge(asset.source)}
              ${asset.agent ? '<span class="badge accent" title="Reports in by itself">Agent</span>' : ''}
              ${asset.scan_status === 'failed' ? `<span class="badge danger" title="${esc(asset.scan_error || '')}">Last scan failed</span>` : ''}
            </div>
            <div class="sub">${esc([assetTypeLabel(asset.asset_type), asset.model, asset.location_name, asset.department]
              .filter(Boolean).join(' · '))}</div>
            <div class="row small faint" style="gap:14px;margin-top:5px">
              ${asset.ip_address ? `<span class="mono">${esc(asset.ip_address)}</span>` : ''}
              ${asset.logged_on_user ? `<span>User: <b>${esc(asset.logged_on_user)}</b></span>` : ''}
              ${asset.last_scanned_at ? `<span>Scanned ${esc(relTime(asset.last_scanned_at))}</span>` : '<span>Never scanned</span>'}
              ${asset.uptime_seconds ? `<span>Up ${esc(fmtUptime(asset.uptime_seconds))}</span>` : ''}
            </div>
          </div>
          <div class="actions" style="margin-left:auto">
            <a class="btn" href="#/assets">← Assets</a>
            ${store.canEdit ? '<button class="btn" data-act="edit">Edit</button>' : ''}
            ${store.canEdit ? '<button class="btn" data-act="rescan">Scan now</button>' : ''}
            ${store.canEdit && isEndpoint(asset.asset_type)
              ? `<button class="btn" data-act="assign">${holder ? 'Reassign' : 'Assign'}</button>` : ''}
            ${options && options.reachable ? '<button class="btn btn-primary" data-act="options">Actions ▾</button>' : ''}
          </div>
        </div>

        ${holder ? `
          <div class="holder-strip">
            <span class="k">Assigned to</span>
            <button class="link-btn" data-open-user="${holder.user_id}"><b>${esc(holder.display_name || holder.username)}</b></button>
            <span class="faint">${esc([holder.user_title, holder.user_department].filter(Boolean).join(' · '))}</span>
            <span class="faint">since ${esc(fmtDate(holder.start_date))} (${esc(holder.days_held)} days)</span>
            ${store.canEdit ? '<button class="btn btn-sm" style="margin-left:auto" data-act="release">Release</button>' : ''}
          </div>` : ''}

        ${asset.groups.length ? `
          <div class="row" style="gap:6px;margin-top:10px">
            ${asset.groups.map((g) => `<a class="badge accent" href="#/assets?group_id=${g.id}">${esc(g.name)}</a>`).join('')}
          </div>` : ''}
      </div>

      <div class="asset-layout">
        <nav class="asset-nav">
          ${sections.map((s) => `
            <a href="#/asset/${asset.id}?tab=${s.key}" class="${s.key === active.key ? 'active' : ''}" data-tab="${s.key}">
              ${esc(s.label)}${s.count !== undefined ? `<span class="n">${s.count}</span>` : ''}
            </a>`).join('')}
        </nav>
        <div class="asset-body card">
          <div class="card-body" id="asset-panel">${active.html()}</div>
        </div>
      </div>`;

    /* ------------------------------------------------------- behaviour */

    // Switching category rewrites the URL, so a tab is shareable and the
    // browser back button does what it should.
    for (const link of $$('.asset-nav a', root)) {
      link.addEventListener('click', (event) => {
        event.preventDefault();
        const key = link.dataset.tab;
        const section = sections.find((s) => s.key === key);
        history.replaceState(null, '', `#/asset/${asset.id}?tab=${key}`);
        for (const other of $$('.asset-nav a', root)) other.classList.toggle('active', other === link);
        $('#asset-panel', root).innerHTML = section.html();
        if (section.mount) section.mount($('#asset-panel', root));
      });
    }
    if (active.mount) active.mount($('#asset-panel', root));

    root.addEventListener('click', async (event) => {
      const userLink = event.target.closest('[data-open-user]');
      if (userLink) { location.hash = `#/users/${userLink.dataset.openUser}`; return; }

      const assetLink = event.target.closest('[data-open-asset]');
      if (assetLink) { location.hash = `#/asset/${assetLink.dataset.openAsset}`; return; }

      const softwareLink = event.target.closest('[data-software]');
      if (softwareLink) { location.hash = `#/software?name=${encodeURIComponent(softwareLink.dataset.software)}`; return; }

      if (event.target.closest('[data-act=edit]')) {
        if (await assetDialog(asset)) reload(asset.id);
      }
      if (event.target.closest('[data-act=assign]')) {
        if (await assignDialog({ asset })) reload(asset.id);
      }
      if (event.target.closest('[data-act=release]') && holder) {
        if (await endAssignmentDialog({ ...holder, asset_name: asset.name })) reload(asset.id);
      }
      if (event.target.closest('[data-act=options]')) {
        await optionsMenu(asset, options);
      }

      if (event.target.closest('[data-act=rescan]')) {
        const button = event.target.closest('[data-act=rescan]');
        button.disabled = true;
        button.innerHTML = '<span class="spinner"></span> Scanning…';
        try {
          const result = await api.post(`/api/scan/asset/${asset.id}`);
          toast(`Scanned over ${result.method} in ${Math.round(result.duration_ms / 100) / 10}s.`);
          reload(asset.id);
        } catch (err) {
          toast(err.message, 'error', 12000);
          button.disabled = false;
          button.textContent = 'Scan now';
        }
      }

      const removeSoftware = event.target.closest('[data-uninstall]');
      if (removeSoftware) {
        const { uninstallDialog } = await import('./deploy.js');
        await uninstallDialog(removeSoftware.dataset.uninstall, [asset.id]);
      }
    });
  },
};

function reload(id) {
  window.dispatchEvent(new CustomEvent('portal:refresh'));
  location.hash = `#/asset/${id}`;
}

const isEndpoint = (type) => ['windows', 'linux', 'mac', 'vm', 'mobile'].includes(type);

/* ==================================================== sections ======== */

function buildSections(a) {
  const sections = [
    { key: 'summary', label: 'Summary', html: () => summary(a) },
  ];

  if (a.processors.length || a.memory.length || a.disks.length || a.monitors.length || a.video.length) {
    sections.push({ key: 'hardware', label: 'Hardware', html: () => hardware(a) });
  }
  if (a.software.length) {
    sections.push({ key: 'software', label: 'Software', count: a.software.length, html: () => software(a), mount: mountSoftwareFilter });
  }
  if (a.updates.length || a.services.length || a.shares.length || a.local_users.length || a.startup.length) {
    sections.push({ key: 'windows', label: 'Windows', html: () => windows(a) });
  }
  if (a.network.length || a.ports.length) {
    sections.push({ key: 'network', label: 'Network', html: () => network(a) });
  }
  if (a.security.length || a.volumes.length) {
    sections.push({ key: 'security', label: 'Security', html: () => security(a) });
  }
  if (a.devices.length || a.printers.length) {
    sections.push({ key: 'devices', label: 'Devices', count: a.devices.length + a.printers.length, html: () => devices(a) });
  }
  if (a.events.length) {
    sections.push({ key: 'events', label: 'Event errors', count: a.events.length, html: () => events(a) });
  }
  if (a.environment.length) {
    sections.push({ key: 'environment', label: 'Environment', count: a.environment.length, html: () => environment(a) });
  }
  if (a.supplies.length) {
    sections.push({ key: 'supplies', label: 'Consumables', count: a.supplies.length, html: () => supplies(a) });
  }

  sections.push({ key: 'custom', label: 'Custom fields', html: () => customFields(a), mount: (host) => mountCustomFields(host, a) });
  sections.push({ key: 'links', label: 'Groups & links', html: () => links(a), mount: (host) => mountLinks(host, a) });
  sections.push({ key: 'history', label: 'History', count: a.history.length, html: () => historyPanel(a), mount: (host) => mountHistory(host, a) });

  if (a.deployments.length) {
    sections.push({ key: 'deployments', label: 'Deployments', count: a.deployments.length, html: () => deployments(a) });
  }
  sections.push({ key: 'scans', label: 'Scan log', html: () => scanLog(a) });

  return sections;
}

/* ------------------------------------------------------------ panels -- */

function summary(a) {
  return `
    <div class="detail-grid">
      ${item('Asset type', assetTypeLabel(a.asset_type))}
      ${item('Form factor', a.form_factor ? titleCase(a.form_factor) : null)}
      ${item('Manufacturer', a.manufacturer)}
      ${item('Model', a.model)}
      ${item('Serial number', a.serial_number, true)}
      ${item('Asset tag', a.asset_tag, true)}
      ${item('Operating system', [a.os, a.os_version].filter(Boolean).join(' '))}
      ${item('OS build', a.os_build, true)}
      ${item('Architecture', a.os_architecture)}
      ${item('Installed', a.os_install_date ? fmtDate(a.os_install_date) : null)}
      ${item('Domain', a.domain || a.workgroup)}
      ${item('DNS name', a.fqdn || a.dns_name, true)}
      ${item('IP address', a.ip_address, true)}
      ${item('MAC address', a.mac_address, true)}
      ${item('MAC vendor', a.mac_vendor)}
      ${item('Last logged-on user', a.logged_on_user
        ? a.logged_on_user + (a.logged_on_at ? `  (seen ${fmtDateTime(a.logged_on_at)})` : '') : null)}
      ${item('Uptime', fmtUptime(a.uptime_seconds))}
      ${item('Department', a.department)}
      ${item('Room / desk', a.room)}
      ${item('Purchased', a.purchase_date ? fmtDate(a.purchase_date) : null)}
      ${warranty(a)}
      ${item('First seen', a.first_seen ? fmtDateTime(a.first_seen) : null)}
      ${item('Last scanned', a.last_scanned_at ? `${fmtDateTime(a.last_scanned_at)} (${a.scan_method || 'unknown'})` : null)}
      ${a.snmp_descr ? item('SNMP description', a.snmp_descr) : ''}
      ${a.snmp_location ? item('SNMP location', a.snmp_location) : ''}
    </div>
    ${a.description || a.notes ? `<div class="detail-grid" style="margin-top:16px">
      ${a.description ? item('Description', a.description) : ''}
      ${a.notes ? item('Notes', a.notes) : ''}</div>` : ''}
    ${a.locked_fields.length ? `<div class="inline-note" style="margin-top:16px">
      <b>${a.locked_fields.length} field(s) pinned against scans:</b> ${esc(a.locked_fields.join(', '))}.
      Edits you make by hand are never overwritten by a scan or sync.</div>` : ''}
    ${a.scan_error ? `<div class="inline-error" style="margin-top:16px"><b>Last scan failed:</b><br>${esc(a.scan_error)}</div>` : ''}`;
}

function hardware(a) {
  return `
    <div class="detail-grid" style="margin-bottom:18px">
      ${item('Processor', a.cpu_name)}
      ${item('Cores / threads', a.cpu_cores ? `${a.cpu_cores} / ${a.cpu_logical || a.cpu_cores}` : null)}
      ${item('Clock speed', fmtMhz(a.cpu_speed_mhz))}
      ${item('Installed memory', fmtBytes(a.memory_bytes))}
      ${item('Memory slots', a.memory_slots_total ? `${a.memory_slots_used || 0} of ${a.memory_slots_total} used` : null)}
      ${item('BIOS', [a.bios_vendor, a.bios_version].filter(Boolean).join(' '))}
      ${item('BIOS date', a.bios_date ? fmtDate(a.bios_date) : null)}
      ${item('TPM', a.tpm_version)}
      ${item('Secure Boot', a.secure_boot === null ? null : (a.secure_boot ? 'Enabled' : 'Disabled'))}
      ${item('Virtual machine', a.is_virtual === null ? null : (a.is_virtual ? 'Yes' : 'No'))}
    </div>
    ${a.disks.length ? section('Storage', table(
      ['Drive', 'Label', 'File system', 'Capacity', 'Free', 'Model'],
      a.disks.map((d) => [d.drive || '', d.label || '', d.file_system || '',
        fmtBytes(d.size_bytes), diskFree(d), d.model || '']), [3, 4], [4])) : ''}
    ${a.processors.length ? section('Processors', table(['Name', 'Cores', 'Threads', 'Speed', 'Socket'],
      a.processors.map((c) => [c.name || '', c.cores ?? '', c.logical ?? '', fmtMhz(c.speed_mhz), c.socket || '']), [1, 2])) : ''}
    ${a.memory.length ? section('Memory modules', table(['Slot', 'Capacity', 'Speed', 'Type', 'Manufacturer', 'Part number'],
      a.memory.map((m) => [m.slot || '', fmtBytes(m.capacity_bytes), m.speed_mhz ? `${m.speed_mhz} MHz` : '',
        m.memory_type || m.form_factor || '', m.manufacturer || '', m.part_number || '']), [1])) : ''}
    ${a.video.length ? section('Graphics', table(['Adapter', 'Memory', 'Driver', 'Resolution'],
      a.video.map((v) => [v.name || '', fmtBytes(v.ram_bytes), v.driver_version || '', v.resolution || '']), [1])) : ''}
    ${a.monitors.length ? section('Monitors', table(['Manufacturer', 'Model', 'Serial number', 'Year'],
      a.monitors.map((m) => [m.manufacturer || '', m.model || '', m.serial_number || '', m.year || '']))) : ''}`;
}

function software(a) {
  return `
    <div class="row" style="margin-bottom:10px">
      <input class="sw-filter" placeholder="Filter ${a.software.length} installed titles…" style="max-width:320px">
      <span class="spacer" style="flex:1"></span>
      <span class="muted small">Click a title to see everywhere else it is installed</span>
    </div>
    <div class="table-wrap">
      <table class="data">
        <thead><tr><th>Software</th><th>Version</th><th>Publisher</th><th>Installed</th><th class="num">Size</th><th></th></tr></thead>
        <tbody>
          ${a.software.map((s) => `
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
                      : '<span class="faint small" title="No uninstall command recorded. Re-scan the machine.">—</span>')
                  : ''}
              </td>
            </tr>`).join('')}
        </tbody>
      </table>
    </div>`;
}

function mountSoftwareFilter(host) {
  const filter = $('.sw-filter', host);
  if (!filter) return;
  filter.addEventListener('input', () => {
    const term = filter.value.trim().toLowerCase();
    for (const tr of $$('[data-sw-row]', host)) {
      tr.hidden = term !== '' && !tr.dataset.swRow.includes(term);
    }
  });
}

function windows(a) {
  return `
    ${a.updates.length ? section(`Installed updates (${a.updates.length})`, table(['Hotfix', 'Description', 'Installed on'],
      a.updates.map((u) => [u.hotfix_id || '', u.description || '', u.installed_on ? fmtDate(u.installed_on) : '']))) : ''}
    ${a.startup.length ? section(`Startup programs (${a.startup.length})`, table(['Name', 'Command', 'Location', 'Runs as'],
      a.startup.map((s) => [s.name || '', s.command || '', s.location || '', s.run_as || '']))) : ''}
    ${a.services.length ? section(`Services (${a.services.length})`, table(['Service', 'State', 'Startup', 'Account'],
      a.services.map((s) => [s.display_name || s.name || '',
        s.state === 'Running' ? '<span class="badge ok">Running</span>' : `<span class="badge">${esc(s.state || '')}</span>`,
        s.start_mode || '', s.account || '']), [], [1])) : ''}
    ${a.shares.length ? section('Shares', table(['Name', 'Path', 'Description'],
      a.shares.map((s) => [s.name || '', s.path || '', s.description || '']))) : ''}
    ${a.local_users.length ? section('Local accounts', table(['Name', 'Full name', 'Disabled'],
      a.local_users.map((u) => [u.name || '', u.full_name || '', u.disabled ? 'Yes' : 'No']))) : ''}`;
}

function network(a) {
  return `
    ${a.network.length ? section('Network adapters', table(
      ['Adapter', 'MAC address', 'IP address', 'Gateway', 'DNS', 'DHCP'],
      a.network.map((n) => [n.name || '', n.mac_address || '', n.ip_addresses || '',
        n.gateway || '', n.dns_servers || '', n.dhcp_enabled ? 'Yes' : 'No']))) : ''}
    ${a.ports.length ? section('Open TCP ports', `<div class="row" style="gap:6px">
      ${a.ports.map((p) => `<span class="badge info">${p.port}${p.service ? ` · ${esc(p.service)}` : ''}</span>`).join('')}
    </div>`) : ''}`;
}

function security(a) {
  return `
    ${a.security.length ? section('Security products', table(['Product', 'Type', 'Enabled', 'Definitions'],
      a.security.map((s) => [s.product || '', titleCase(s.kind || ''),
        s.enabled === null ? '' : (s.enabled ? '<span class="badge ok">Enabled</span>' : '<span class="badge danger">Disabled</span>'),
        s.up_to_date === null ? '' : (s.up_to_date ? '<span class="badge ok">Up to date</span>' : '<span class="badge warn">Out of date</span>')]),
      [], [2, 3])) : ''}
    ${a.volumes.length ? section('Disk encryption (BitLocker)', table(['Drive', 'Protection', 'Method'],
      a.volumes.map((v) => [v.drive || '',
        v.protection === 'On' ? '<span class="badge ok">On</span>' : `<span class="badge warn">${esc(v.protection || 'Unknown')}</span>`,
        v.method || '']), [], [1])) : ''}
    ${!a.security.length && !a.volumes.length
      ? '<p class="muted" style="margin:0">Nothing recorded. Re-scan with the security and BitLocker sections included.</p>' : ''}`;
}

function devices(a) {
  return `
    ${a.printers.length ? section(`Printers (${a.printers.length})`, table(['Name', 'Driver', 'Port', 'Default', 'Network'],
      a.printers.map((p) => [p.name || '', p.driver || '', p.port || '',
        p.is_default ? 'Yes' : '', p.is_network ? 'Yes' : '']))) : ''}
    ${a.devices.length ? section(`Connected devices (${a.devices.length})`, table(['Device', 'Class', 'Manufacturer', 'Status'],
      a.devices.map((d) => [d.name || '', d.device_class || '', d.manufacturer || '', d.status || '']))) : ''}`;
}

function events(a) {
  return `
    <p class="muted small" style="margin:0 0 12px">Errors from the System and Application logs at the last scan, newest first.</p>
    ${table(['When', 'Log', 'Source', 'ID', 'Message'],
      a.events.map((e) => [e.logged_at ? fmtDateTime(e.logged_at) : '', e.log_name || '',
        e.source || '', e.event_id ?? '', e.message || '']), [3])}`;
}

function environment(a) {
  return table(['Scope', 'Name', 'Value'],
    a.environment.map((e) => [titleCase(e.scope || ''), e.name || '', e.value || '']));
}

function supplies(a) {
  const colours = {
    black: '#3b3b3b', cyan: '#00b7eb', magenta: '#d6009a', yellow: '#f4c000',
    drum: '#7a5cc6', waste: '#8a8a8a', fuser: '#c96f2a', other: '#6b7c93',
  };
  return `<div class="supply-grid">
    ${a.supplies.map((s) => {
      const pct = s.percent ?? null;
      const tone = pct === null ? '' : (pct <= 10 ? 'danger' : (pct <= 25 ? 'warn' : ''));
      return `<div class="supply">
        <div class="row" style="justify-content:space-between">
          <span class="small" style="font-weight:600">${esc(s.name)}</span>
          <span class="${tone ? `badge ${tone}` : 'small muted'}">${pct === null ? 'Unknown' : `${pct}%`}</span>
        </div>
        <div class="supply-bar"><i style="width:${pct === null ? 0 : pct}%;background:${colours[s.colour] || colours.other}"></i></div>
        <div class="small faint">${esc(titleCase(s.colour || 'other'))}</div>
      </div>`;
    }).join('')}
  </div>`;
}

/* ------------------------------------------------------ custom fields -- */

function customFields(a) {
  if (!a.custom_fields.length) {
    return `<div class="empty"><h3>No custom fields defined</h3>
      <p>Custom fields hold information no scan can know — cost centre, purchase order, supplier, lease end.</p>
      ${store.isAdmin ? '<a class="btn btn-primary" href="#/fields">Define custom fields</a>' : ''}</div>`;
  }
  return `
    <div class="inline-note" style="margin-bottom:14px">These values belong to the portal. No scan or directory sync ever changes them.</div>
    <div class="form-grid" data-custom>
      ${a.custom_fields.map((f) => `
        <div class="field">
          <label>${esc(f.label)}</label>
          ${fieldInput(f)}
          ${f.help_text ? `<span class="help">${esc(f.help_text)}</span>` : ''}
          ${f.updated_at ? `<span class="help faint">Set by ${esc(f.updated_by || 'someone')} ${esc(relTime(f.updated_at))}</span>` : ''}
        </div>`).join('')}
    </div>
    ${store.canEdit ? '<div class="row" style="margin-top:16px"><button class="btn btn-primary" data-act="save-custom">Save custom fields</button></div>' : ''}`;
}

function fieldInput(f) {
  const value = f.value ?? '';
  const disabled = store.canEdit ? '' : 'disabled';
  if (f.field_type === 'select') {
    const options = JSON.parse(f.options || '[]');
    return `<select name="${esc(f.key)}" ${disabled}>
      <option value="">—</option>
      ${options.map((o) => `<option ${o === value ? 'selected' : ''}>${esc(o)}</option>`).join('')}
    </select>`;
  }
  if (f.field_type === 'textarea') return `<textarea name="${esc(f.key)}" ${disabled}>${esc(value)}</textarea>`;
  if (f.field_type === 'boolean') {
    return `<select name="${esc(f.key)}" ${disabled}>
      <option value="">—</option>
      <option value="yes" ${value === 'yes' ? 'selected' : ''}>Yes</option>
      <option value="no" ${value === 'no' ? 'selected' : ''}>No</option>
    </select>`;
  }
  const type = f.field_type === 'number' ? 'number' : (f.field_type === 'date' ? 'date' : 'text');
  return `<input type="${type}" name="${esc(f.key)}" value="${esc(value)}" ${disabled}>`;
}

function mountCustomFields(host, a) {
  const save = $('[data-act=save-custom]', host);
  if (!save) return;
  save.addEventListener('click', async () => {
    save.disabled = true;
    try {
      await api.put(`/api/assets/${a.id}/custom-fields`, { values: formData($('[data-custom]', host)) });
      toast('Custom fields saved.');
    } catch (err) {
      toast(err.message, 'error', 9000);
    } finally {
      save.disabled = false;
    }
  });
}

/* -------------------------------------------------- groups & relations -- */

const RELATIONS = [
  ['runs_on', 'runs on'], ['hosts', 'hosts'], ['connected_to', 'is connected to'],
  ['depends_on', 'depends on'], ['backs_up', 'backs up'], ['replaces', 'replaces'], ['part_of', 'is part of'],
];

function links(a) {
  return `
    <div class="sub-section">
      <h3>Groups</h3>
      ${a.groups.length
        ? `<div class="row" style="gap:6px">${a.groups.map((g) => `
            <a class="badge accent" href="#/assets?group_id=${g.id}">${esc(g.name)}${g.kind === 'rule' ? ' (rule)' : ''}</a>`).join('')}</div>`
        : '<p class="muted small" style="margin:0">Not in any group.</p>'}
      ${store.canEdit ? '<div class="row" style="margin-top:10px"><button class="btn btn-sm" data-act="groups">Manage groups</button><a class="btn btn-sm btn-ghost" href="#/groups">All groups</a></div>' : ''}
    </div>

    <div class="sub-section">
      <h3>Related assets</h3>
      ${a.relations.length ? `
        <div class="table-wrap"><table class="data"><tbody>
          ${a.relations.map((r) => `
            <tr>
              <td class="small muted" style="width:150px">${esc(r.direction === 'child'
                ? (RELATIONS.find((x) => x[0] === r.relation) || [, r.relation])[1]
                : `is ${(RELATIONS.find((x) => x[0] === r.relation) || [, r.relation])[1]} by`)}</td>
              <td><button class="link-btn" data-open-asset="${r.other_id}">${assetGlyph(r.other_type)} ${esc(r.other_name)}</button></td>
              <td class="small muted">${esc(r.notes || '')}</td>
              <td class="actions">${store.canEdit ? `<button class="btn btn-sm btn-danger" data-del-rel="${r.id}">Remove</button>` : ''}</td>
            </tr>`).join('')}
        </tbody></table></div>`
        : '<p class="muted small" style="margin:0">No related assets. Link a VM to its host, a monitor to its PC, or a machine to the switch it plugs into.</p>'}
      ${store.canEdit ? '<div class="row" style="margin-top:10px"><button class="btn btn-sm" data-act="add-rel">Add a link</button></div>' : ''}
    </div>`;
}

function mountLinks(host, a) {
  const groupsBtn = $('[data-act=groups]', host);
  if (groupsBtn) groupsBtn.addEventListener('click', () => groupsDialog(a));

  const addBtn = $('[data-act=add-rel]', host);
  if (addBtn) addBtn.addEventListener('click', () => relationDialog(a));

  host.addEventListener('click', async (event) => {
    const del = event.target.closest('[data-del-rel]');
    if (!del) return;
    await api.del(`/api/assets/${a.id}/relations/${del.dataset.delRel}`);
    toast('Link removed.', 'info');
    reload(a.id);
  });
}

async function groupsDialog(a) {
  const groups = (await api.get('/api/organise/groups')).filter((g) => g.kind === 'manual');
  if (!groups.length) {
    toast('No manual groups exist yet. Create one under Groups.', 'info', 8000);
    return;
  }
  const inGroup = new Set(a.groups.map((g) => g.id));

  const saved = await modal({
    title: `Groups for ${a.name}`,
    subtitle: 'Rule-based groups fill themselves and are not listed here.',
    body: `<div class="check-grid">
      ${groups.map((g) => `
        <label class="check">
          <input type="checkbox" data-group="${g.id}" ${inGroup.has(g.id) ? 'checked' : ''}>
          <span>${esc(g.name)} <span class="faint">· ${g.member_count} member(s)</span></span>
        </label>`).join('')}
    </div>`,
    footer: `<button class="btn" data-act="cancel" type="button">Cancel</button>
             <button class="btn btn-primary" data-act="save" type="button">Save</button>`,
    onMount(dialog, close) {
      dialog.querySelector('[data-act=cancel]').addEventListener('click', () => close(false));
      dialog.querySelector('[data-act=save]').addEventListener('click', async (event) => {
        event.target.disabled = true;
        try {
          for (const box of $$('[data-group]', dialog)) {
            const id = Number(box.dataset.group);
            const wanted = box.checked;
            if (wanted === inGroup.has(id)) continue;
            await api.post(`/api/organise/groups/${id}/members`,
              wanted ? { add: [a.id] } : { remove: [a.id] });
          }
          toast('Groups updated.');
          close(true);
        } catch (err) {
          toast(err.message, 'error');
          event.target.disabled = false;
        }
      });
    },
  });
  if (saved) reload(a.id);
}

async function relationDialog(a) {
  const { pickerHtml, mountPicker } = await import('./shared.js');
  const saved = await modal({
    title: `Link ${a.name} to another asset`,
    body: `
      <div class="inline-error" data-error hidden></div>
      <div class="field">
        <label>This asset…</label>
        <select name="relation">${RELATIONS.map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select>
      </div>
      ${pickerHtml({ name: 'other_id', label: 'the asset', placeholder: 'Search by name, serial or IP…', required: true })}
      <div class="field"><label>Notes</label><input name="notes"></div>`,
    footer: `<button class="btn" data-act="cancel" type="button">Cancel</button>
             <button class="btn btn-primary" data-act="save" type="button">Add link</button>`,
    onMount(dialog, close) {
      mountPicker(dialog, 'other_id', { kind: 'asset', exclude: a.id, anyType: true });
      dialog.querySelector('[data-act=cancel]').addEventListener('click', () => close(false));
      dialog.querySelector('[data-act=save]').addEventListener('click', async (event) => {
        const payload = formData(dialog);
        const box = dialog.querySelector('[data-error]');
        if (!payload.other_id) { box.hidden = false; box.textContent = 'Choose an asset.'; return; }
        event.target.disabled = true;
        try {
          await api.post(`/api/assets/${a.id}/relations`, payload);
          toast('Link added.');
          close(true);
        } catch (err) {
          box.hidden = false; box.textContent = err.message;
          event.target.disabled = false;
        }
      });
    },
  });
  if (saved) reload(a.id);
}

/* ----------------------------------------------------------- history -- */

// Deliberately not called "history" - that shadows window.history, and
// history.replaceState below would stop being a function.
function historyPanel(a) {
  const tl = timeline(a.history, { perspective: 'asset', assetName: a.name, onAction: () => {} });
  return `<div data-timeline>${tl.html}</div>`;
}

function mountHistory(host, a) {
  const tl = timeline(a.history, {
    perspective: 'asset',
    assetName: a.name,
    onAction: (event) => {
      if (event.type === 'open-user') location.hash = `#/users/${event.id}`;
      if (event.type === 'changed') reload(a.id);
    },
  });
  const node = $('[data-timeline]', host);
  if (node) { node.innerHTML = tl.html; tl.bind(node); }
}

function deployments(a) {
  return table(['When', 'Action', 'Software', 'Result', 'Exit code', 'Detail'],
    a.deployments.map((d) => [
      fmtDateTime(d.job_started), titleCase(d.action), d.package_name || d.software_name || '',
      d.status === 'success' ? '<span class="badge ok">Success</span>' : `<span class="badge danger">${esc(titleCase(d.status))}</span>`,
      d.exit_code ?? '', d.output || d.error || '',
    ]), [4], [3]);
}

function scanLog(a) {
  if (!a.scan_log.length) return '<p class="muted" style="margin:0">No scan has touched this asset yet.</p>';
  return table(['When', 'Run', 'Method', 'Result', 'Message', 'Took'],
    a.scan_log.map((l) => [fmtDateTime(l.ts), l.target_name || '', l.method || '',
      l.status === 'ok' ? '<span class="badge ok">OK</span>' : '<span class="badge danger">Failed</span>',
      l.message || '', l.duration_ms ? `${Math.round(l.duration_ms / 100) / 10}s` : '']), [], [3]);
}

/* ================================================== asset options ===== */

async function optionsMenu(asset, options) {
  const can = options.can;
  const choice = await modal({
    title: `Actions on ${asset.name}`,
    subtitle: options.host ? `Reaching it on ${options.host}` : 'Not reachable',
    body: `
      ${options.notes.length ? `<div class="inline-note">${options.notes.map(esc).join('<br>')}</div>` : ''}
      <div class="action-grid">
        ${actionButton('reboot', '⟳', 'Restart', 'Warns the user, then restarts', !can.power)}
        ${actionButton('shutdown', '⏻', 'Shut down', 'Warns the user, then powers off', !can.power)}
        ${actionButton('logoff', '⇤', 'Sign out user', 'Signs out the console session', !can.power)}
        ${actionButton('wake', '⏰', 'Wake on LAN', options.mac_address ? `Magic packet to ${options.mac_address}` : 'No MAC recorded', !can.wake)}
        ${actionButton('command', '❯', 'Run a command', 'PowerShell, with the output returned', !can.command)}
        ${actionButton('services', '⚙', 'Services', 'Live list; start, stop or restart', !can.services)}
        ${actionButton('processes', '▤', 'Processes', 'Live list; end a process', !can.processes)}
        ${actionButton('rdp', '🖵', 'Remote desktop', 'Downloads an .rdp file', !options.host)}
      </div>
      ${options.shortcuts ? `
        <div class="sub-section" style="margin-top:18px">
          <h3>Open with your own tools</h3>
          <div class="stack" style="gap:8px">
            ${shortcut('Admin share', options.shortcuts.admin_share)}
            ${shortcut('Computer Management', options.shortcuts.computer_management)}
            ${shortcut('Event Viewer', options.shortcuts.event_viewer)}
            ${shortcut('PowerShell session', options.shortcuts.powershell_session)}
          </div>
        </div>` : ''}`,
    footer: '<button class="btn" data-act="close" type="button">Close</button>',
    onMount(dialog, close) {
      dialog.querySelector('[data-act=close]').addEventListener('click', () => close(null));
      dialog.addEventListener('click', (event) => {
        const copy = event.target.closest('[data-copy]');
        if (copy) {
          navigator.clipboard.writeText(copy.dataset.copy).then(
            () => toast('Copied.'),
            () => toast('Could not copy to the clipboard.', 'error')
          );
          return;
        }
        const button = event.target.closest('[data-action]');
        if (button && !button.disabled) close(button.dataset.action);
      });
    },
  });

  if (!choice) return;
  if (choice === 'rdp') { download(`/api/actions/${asset.id}/rdp`); return; }
  if (choice === 'wake') { await runSimple(asset, 'wake'); return; }
  if (choice === 'command') { await commandDialog(asset); return; }
  if (choice === 'services') { await servicesDialog(asset); return; }
  if (choice === 'processes') { await processesDialog(asset); return; }
  await powerDialog(asset, choice);
}

function actionButton(action, glyph, label, hint, disabled) {
  return `
    <button class="action-tile" data-action="${action}" ${disabled ? 'disabled' : ''}>
      <span class="g">${glyph}</span>
      <span class="l">${esc(label)}</span>
      <span class="h">${esc(hint)}</span>
    </button>`;
}

function shortcut(label, value) {
  return `<div class="row" style="gap:8px">
    <span class="small muted" style="width:170px">${esc(label)}</span>
    <span class="mono small trunc" style="flex:1">${esc(value)}</span>
    <button class="btn btn-sm" data-copy="${esc(value)}">Copy</button>
  </div>`;
}

async function powerDialog(asset, action) {
  const labels = { reboot: 'Restart', shutdown: 'Shut down', logoff: 'Sign out the user on' };
  const confirmed = await modal({
    title: `${labels[action]} ${asset.name}?`,
    body: `
      <div class="inline-error"><b>Somebody may be using this machine.</b>
        ${action === 'logoff' ? 'Signing them out closes their applications.' : 'Unsaved work will be lost.'}</div>
      ${action === 'logoff' ? '' : `
        <div class="form-grid">
          <div class="field"><label>Warn them for</label>
            <select name="delay_seconds">
              <option value="0">No warning — immediately</option>
              <option value="60" selected>1 minute</option>
              <option value="300">5 minutes</option>
              <option value="900">15 minutes</option>
            </select></div>
          <div class="field"><label>Message on their screen</label>
            <input name="message" value="IT is ${action === 'reboot' ? 'restarting' : 'shutting down'} this computer. Please save your work."></div>
        </div>`}`,
    footer: `<button class="btn" data-act="cancel" type="button">Cancel</button>
             <button class="btn btn-danger" data-act="go" type="button">${labels[action]}</button>`,
    onMount(dialog, close) {
      dialog.querySelector('[data-act=cancel]').addEventListener('click', () => close(null));
      dialog.querySelector('[data-act=go]').addEventListener('click', () => close(formData(dialog)));
    },
  });
  if (!confirmed) return;
  await runSimple(asset, action, confirmed);
}

async function runSimple(asset, action, extra = {}) {
  const progress = toast(`Sending ${action}…`, 'info', 0);
  try {
    const endpoint = action === 'wake' ? '/api/actions/wake' : '/api/actions/run';
    const payload = action === 'wake'
      ? { asset_ids: [asset.id] }
      : { action, asset_ids: [asset.id], ...extra };
    const result = await api.post(endpoint, payload);
    progress.remove();
    const first = result.results[0];
    if (first && first.ok) toast(first.output || `${titleCase(action)} sent.`);
    else toast((first && first.error) || 'The action failed.', 'error', 14000);
  } catch (err) {
    progress.remove();
    toast(err.message, 'error', 14000);
  }
}

async function commandDialog(asset) {
  await modal({
    title: `Run a command on ${asset.name}`,
    subtitle: 'PowerShell, as the account the portal runs under.',
    wide: true,
    body: `
      <div class="inline-error"><b>This runs with administrator rights on a live machine.</b>
        Read what you are about to run. It is recorded in the activity log against your name.</div>
      <div class="field">
        <label>Command</label>
        <textarea name="command" rows="4" style="font-family:var(--mono)" placeholder="Get-Service Spooler | Format-List"></textarea>
      </div>
      <div data-output></div>`,
    footer: `<button class="btn" data-act="cancel" type="button">Close</button>
             <button class="btn btn-danger" data-act="go" type="button">Run</button>`,
    onMount(dialog, close) {
      const output = dialog.querySelector('[data-output]');
      dialog.querySelector('[data-act=cancel]').addEventListener('click', () => close(null));
      dialog.querySelector('[data-act=go]').addEventListener('click', async (event) => {
        const command = dialog.querySelector('[name=command]').value.trim();
        if (!command) return;
        event.target.disabled = true;
        output.innerHTML = '<p class="small muted"><span class="spinner"></span> Running…</p>';
        try {
          const result = await api.post('/api/actions/run', { action: 'command', asset_ids: [asset.id], command });
          const first = result.results[0];
          output.innerHTML = `
            <div class="sub-section"><h3>${first.ok ? 'Output' : 'Failed'}</h3>
              <pre class="cmd-output">${esc(first.output || first.error || '(no output)')}</pre></div>`;
        } catch (err) {
          output.innerHTML = `<div class="inline-error">${esc(err.message)}</div>`;
        }
        event.target.disabled = false;
      });
    },
  });
}

async function servicesDialog(asset) {
  await liveDialog(asset, 'services', 'Services', (rows, refresh) => `
    <div class="row" style="margin-bottom:8px">
      <input class="live-filter" placeholder="Filter ${rows.length} services…" style="max-width:300px">
    </div>
    <div class="table-wrap" style="max-height:420px;overflow-y:auto">
      <table class="data">
        <thead><tr><th>Service</th><th>State</th><th>Startup</th><th></th></tr></thead>
        <tbody>
          ${rows.map((s) => `
            <tr data-live-row="${esc((s.display_name + ' ' + s.name).toLowerCase())}">
              <td><div class="row-stack"><span class="primary-cell">${esc(s.display_name || s.name)}</span>
                <span class="sub-cell mono">${esc(s.name)}</span></div></td>
              <td>${s.state === 'Running' ? '<span class="badge ok">Running</span>' : `<span class="badge">${esc(s.state)}</span>`}</td>
              <td class="small">${esc(s.start_mode || '')}</td>
              <td class="actions">
                ${store.isAdmin ? (s.state === 'Running'
                  ? `<button class="btn btn-sm" data-svc="stop" data-name="${esc(s.name)}">Stop</button>
                     <button class="btn btn-sm" data-svc="restart" data-name="${esc(s.name)}">Restart</button>`
                  : `<button class="btn btn-sm" data-svc="start" data-name="${esc(s.name)}">Start</button>`) : ''}
              </td>
            </tr>`).join('')}
        </tbody>
      </table>
    </div>`);
}

async function processesDialog(asset) {
  await liveDialog(asset, 'processes', 'Processes', (rows) => `
    <p class="small muted" style="margin:0 0 8px">Top 60 by memory.</p>
    <div class="table-wrap" style="max-height:420px;overflow-y:auto">
      <table class="data">
        <thead><tr><th>Process</th><th class="num">PID</th><th class="num">Memory</th><th class="num">CPU (s)</th><th></th></tr></thead>
        <tbody>
          ${rows.map((p) => `
            <tr data-live-row="${esc(String(p.name).toLowerCase())}">
              <td class="primary-cell">${esc(p.name)}</td>
              <td class="num mono small">${p.pid}</td>
              <td class="num small">${esc(fmtBytes(p.memory_bytes))}</td>
              <td class="num small">${p.cpu_seconds ?? ''}</td>
              <td class="actions">${store.isAdmin ? `<button class="btn btn-sm btn-danger" data-kill="${p.pid}" data-name="${esc(p.name)}">End</button>` : ''}</td>
            </tr>`).join('')}
        </tbody>
      </table>
    </div>`);
}

/** Shared shell for the live services / processes views. */
async function liveDialog(asset, action, title, renderRows) {
  await modal({
    title: `${title} on ${asset.name}`,
    subtitle: 'Read live from the machine right now.',
    wide: true,
    body: '<div data-live><p class="small muted"><span class="spinner"></span> Reading…</p></div>',
    footer: `<button class="btn left" data-act="refresh" type="button">Refresh</button>
             <button class="btn btn-primary" data-act="close" type="button">Close</button>`,
    onMount(dialog, close) {
      const host = dialog.querySelector('[data-live]') || dialog.querySelector('.modal-body');

      const load = async () => {
        host.innerHTML = '<p class="small muted"><span class="spinner"></span> Reading…</p>';
        try {
          const result = await api.post('/api/actions/inspect', { action, asset_ids: [asset.id] });
          const first = result.results[0];
          if (!first || !first.ok) {
            host.innerHTML = `<div class="inline-error">${esc((first && first.error) || 'Could not read from that machine.')}</div>`;
            return;
          }
          host.innerHTML = renderRows(first.data || [], load);
          const filter = host.querySelector('.live-filter');
          if (filter) {
            filter.addEventListener('input', () => {
              const term = filter.value.trim().toLowerCase();
              for (const tr of $$('[data-live-row]', host)) {
                tr.hidden = term !== '' && !tr.dataset.liveRow.includes(term);
              }
            });
          }
        } catch (err) {
          host.innerHTML = `<div class="inline-error">${esc(err.message)}</div>`;
        }
      };

      dialog.querySelector('[data-act=close]').addEventListener('click', () => close(null));
      dialog.querySelector('[data-act=refresh]').addEventListener('click', load);

      dialog.addEventListener('click', async (event) => {
        const svc = event.target.closest('[data-svc]');
        if (svc) {
          const ok = await confirmDialog({
            title: `${titleCase(svc.dataset.svc)} ${svc.dataset.name}?`,
            message: `This ${svc.dataset.svc}s the service on ${asset.name} straight away.`,
            confirmLabel: titleCase(svc.dataset.svc), danger: svc.dataset.svc !== 'start',
          });
          if (!ok) return;
          try {
            const result = await api.post('/api/actions/run', {
              action: 'service-control', asset_ids: [asset.id],
              target: svc.dataset.name, operation: svc.dataset.svc,
            });
            const first = result.results[0];
            toast(first.ok ? (first.output || 'Done.') : (first.error || 'Failed.'), first.ok ? 'success' : 'error', 9000);
            load();
          } catch (err) { toast(err.message, 'error', 9000); }
          return;
        }

        const kill = event.target.closest('[data-kill]');
        if (kill) {
          const ok = await confirmDialog({
            title: `End ${kill.dataset.name}?`,
            message: `Process ${kill.dataset.kill} is stopped immediately on ${asset.name}. Unsaved work in that program is lost.`,
            confirmLabel: 'End process', danger: true,
          });
          if (!ok) return;
          try {
            const result = await api.post('/api/actions/run', {
              action: 'kill-process', asset_ids: [asset.id], target: kill.dataset.kill,
            });
            const first = result.results[0];
            toast(first.ok ? (first.output || 'Stopped.') : (first.error || 'Failed.'), first.ok ? 'success' : 'error', 9000);
            load();
          } catch (err) { toast(err.message, 'error', 9000); }
        }
      });

      load();
    },
  });
}

/* ----------------------------------------------------------- helpers -- */

function item(label, value, mono = false) {
  return `<div class="detail-item">
    <div class="k">${esc(label)}</div>
    <div class="v ${mono ? 'mono' : ''} ${value ? '' : 'empty-v'}">${value ? esc(value) : '—'}</div>
  </div>`;
}

function warranty(a) {
  if (!a.warranty_expiry) return item('Warranty expires', null);
  const expired = a.warranty_expiry < new Date().toISOString().slice(0, 10);
  return `<div class="detail-item"><div class="k">Warranty expires</div>
    <div class="v">${expired
      ? `<span class="badge danger">${esc(fmtDate(a.warranty_expiry))} · expired</span>`
      : esc(fmtDate(a.warranty_expiry))}</div></div>`;
}

function diskFree(d) {
  if (!d.size_bytes || d.free_bytes === null || d.free_bytes === undefined) return fmtBytes(d.free_bytes) || '';
  const percent = Math.round((d.free_bytes / d.size_bytes) * 100);
  const tone = percent <= 10 ? 'danger' : (percent <= 20 ? 'warn' : '');
  const text = `${fmtBytes(d.free_bytes)} (${percent}%)`;
  return tone ? `<span class="badge ${tone}">${text}</span>` : text;
}

function section(title, inner) {
  return `<div class="sub-section"><h3>${esc(title)}</h3>${inner}</div>`;
}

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
