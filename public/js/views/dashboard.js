import {
  esc, fmtDate, fmtBytes, relTime, barChart, titleCase, assetGlyph, assetTypeLabel,
} from '../util.js';
import { api } from '../api.js';
import { store } from '../store.js';
import { assignDialog } from './shared.js';

export default {
  async render(root) {
    const data = await api.dashboard(store.scope ? `?location_id=${store.scope}` : '');
    const t = data.totals;
    const scopeName = store.scope ? store.locationName(store.scope) : 'all locations';

    root.innerHTML = `
      <div class="view-head">
        <div>
          <h1>Overview</h1>
          <div class="sub">Assets, software and assignments across ${esc(scopeName)}.</div>
        </div>
        <div class="actions">
          ${store.isAdmin ? '<a class="btn" href="#/scan">Scan the network</a>' : ''}
          ${store.canEdit ? '<button class="btn btn-primary" data-act="assign">＋ New assignment</button>' : ''}
          <button class="btn" data-act="refresh">Refresh</button>
        </div>
      </div>

      <div class="stat-grid">
        <div class="stat clickable" data-go="#/assets">
          <span class="label">Assets</span>
          <span class="value">${t.assets}</span>
          <span class="foot">${t.endpoints} computers · ${t.networkDevices} network devices</span>
        </div>
        <div class="stat clickable" data-go="#/assets?category=endpoints&assigned=yes">
          <span class="label">Computers in use</span>
          <span class="value">${t.assignedAssets}</span>
          <span class="foot">${t.unassignedAssets} available to hand out</span>
          <span class="meter"><i style="width:${t.assignmentRate}%"></i></span>
        </div>
        <div class="stat clickable" data-go="#/assets?scanned=never">
          <span class="label">Scan coverage</span>
          <span class="value">${t.scanCoverage}%</span>
          <span class="foot">${t.neverScanned} never scanned${t.scanFailed ? ` · ${t.scanFailed} failed` : ''}</span>
          <span class="meter"><i style="width:${t.scanCoverage}%"></i></span>
        </div>
        <div class="stat clickable" data-go="#/software">
          <span class="label">Software titles</span>
          <span class="value">${t.softwareTitles}</span>
          <span class="foot">${t.softwareInstalls} installations</span>
        </div>
        <div class="stat clickable" data-go="#/users?assigned=no">
          <span class="label">Users without a computer</span>
          <span class="value">${t.usersWithoutAsset}</span>
          <span class="foot">Active accounts only</span>
        </div>
        <div class="stat clickable" data-go="#/assets?disk=low">
          <span class="label">Low disk space</span>
          <span class="value">${t.lowDisk}</span>
          <span class="foot">Under 10% free</span>
        </div>
        <div class="stat clickable" data-go="#/assets?warranty=expiring">
          <span class="label">Warranty expiring</span>
          <span class="value">${t.warrantyExpiring}</span>
          <span class="foot">Within 90 days</span>
        </div>
        <div class="stat clickable" data-go="#/assignments?state=ended">
          <span class="label">Past assignments</span>
          <span class="value">${t.historicalAssignments}</span>
          <span class="foot">Closed history records</span>
        </div>
      </div>

      <div class="card" style="margin-bottom:16px">
        <div class="card-head">
          <h2>Assets by type</h2>
          <div class="actions"><a class="btn btn-sm" href="#/assets">Browse all</a></div>
        </div>
        <div class="card-body">
          <div class="type-tiles">
            ${data.byType.map((row) => `
              <button class="type-tile" data-go="#/assets?asset_type=${esc(row.asset_type)}">
                <span class="glyph">${assetGlyph(row.asset_type)}</span>
                <span class="n">${row.n}</span>
                <span class="l">${esc(assetTypeLabel(row.asset_type))}</span>
              </button>`).join('')}
          </div>
        </div>
      </div>

      <div class="card" style="margin-bottom:16px">
        <div class="card-head">
          <h2>Locations</h2>
          <div class="actions"><a class="btn btn-sm" href="#/locations">Manage</a></div>
        </div>
        <div class="card-body flush">
          <div class="table-wrap">
            <table class="data">
              <thead>
                <tr>
                  <th>Location</th><th class="num">Users</th><th class="num">Assets</th>
                  <th class="num">Computers</th><th class="num">Assigned</th><th class="num">Available</th>
                  <th class="num">Unscanned</th><th>Coverage</th><th>Last AD sync</th><th></th>
                </tr>
              </thead>
              <tbody>
                ${data.byLocation.map((l) => {
                  const coverage = l.endpoints ? Math.round((l.assigned / l.endpoints) * 100) : 0;
                  return `
                  <tr>
                    <td>
                      <div class="row-stack">
                        <span class="primary-cell">${esc(l.name)}</span>
                        <span class="sub-cell">${esc(l.code)}${l.active ? '' : ' · inactive'}</span>
                      </div>
                    </td>
                    <td class="num">${l.users}</td>
                    <td class="num">${l.assets}</td>
                    <td class="num">${l.endpoints}</td>
                    <td class="num">${l.assigned}</td>
                    <td class="num">${l.unassigned}</td>
                    <td class="num">${l.never_scanned ? `<span class="badge warn">${l.never_scanned}</span>` : 0}</td>
                    <td style="min-width:120px">
                      <span class="meter"><i style="width:${coverage}%"></i></span>
                      <span class="small faint">${coverage}%</span>
                    </td>
                    <td class="small">${l.last_sync
                      ? esc(relTime(l.last_sync))
                      : (l.sync_enabled ? '<span class="badge warn">Never</span>' : '<span class="faint">Not configured</span>')}</td>
                    <td class="actions"><button class="btn btn-sm" data-scope="${l.id}">View</button></td>
                  </tr>`;
                }).join('')}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      <div class="two-col" style="margin-bottom:16px">
        <div class="card">
          <div class="card-head"><h2>Most installed software</h2>
            <div class="actions"><a class="btn btn-sm" href="#/software">Full catalogue</a></div></div>
          <div class="card-body">
            ${barChart(data.topSoftware.map((s) => ({ name: s.name, value: s.installs })))}
          </div>
        </div>

        <div class="card">
          <div class="card-head"><h2>Needs attention</h2></div>
          <div class="card-body flush">
            ${attentionList(data)}
          </div>
        </div>
      </div>

      <div class="two-col" style="margin-bottom:16px">
        <div class="card">
          <div class="card-head"><h2>Recently discovered</h2>
            <div class="actions"><a class="btn btn-sm" href="#/scan">Scanning</a></div></div>
          <div class="card-body flush">
            ${data.recentlyDiscovered.length ? `
            <div class="table-wrap"><table class="data"><tbody>
              ${data.recentlyDiscovered.map((a) => `
                <tr class="clickable" data-go="#/asset/${a.id}">
                  <td>
                    <div class="row" style="gap:8px;flex-wrap:nowrap">
                      <span class="type-glyph">${assetGlyph(a.asset_type)}</span>
                      <span class="row-stack">
                        <span class="primary-cell">${esc(a.name)}</span>
                        <span class="sub-cell">${esc(assetTypeLabel(a.asset_type))}${a.mac_vendor ? ` · ${esc(a.mac_vendor)}` : ''}</span>
                      </span>
                    </div>
                  </td>
                  <td class="mono small">${esc(a.ip_address || '')}</td>
                  <td class="small faint" style="text-align:right">${a.first_seen ? esc(relTime(a.first_seen)) : ''}</td>
                </tr>`).join('')}
            </tbody></table></div>`
            : '<div class="empty"><p>Nothing has been discovered by a scan yet.</p></div>'}
          </div>
        </div>

        <div class="card">
          <div class="card-head"><h2>Recent assignment activity</h2>
            <div class="actions"><a class="btn btn-sm" href="#/assignments">Full history</a></div></div>
          <div class="card-body flush">
            ${data.recentAssignments.length ? `
            <div class="table-wrap"><table class="data"><tbody>
              ${data.recentAssignments.map((a) => `
                <tr class="clickable" data-go="#/asset/${a.asset_id}">
                  <td>
                    <div class="row-stack">
                      <span class="primary-cell">${esc(a.asset_name)}</span>
                      <span class="sub-cell">${esc(a.display_name || a.username)} · ${esc(a.location_name)}</span>
                    </div>
                  </td>
                  <td class="small nowrap">${esc(fmtDate(a.start_date))} →
                    ${a.end_date ? esc(fmtDate(a.end_date)) : '<b>present</b>'}</td>
                  <td style="text-align:right">${a.is_active
                    ? '<span class="badge ok">Current</span>'
                    : '<span class="badge">Ended</span>'}</td>
                </tr>`).join('')}
            </tbody></table></div>` : '<div class="empty"><p>No assignments recorded yet.</p></div>'}
          </div>
        </div>
      </div>

      <div class="two-col">
        <div class="card">
          <div class="card-head"><h2>Estate breakdown</h2></div>
          <div class="card-body">
            <h3 class="muted" style="margin-bottom:9px">Operating systems</h3>
            ${barChart(data.byOs.map((s) => ({ name: s.os, value: s.n })))}
            <div style="height:16px"></div>
            <h3 class="muted" style="margin-bottom:9px">Manufacturers</h3>
            ${barChart(data.byManufacturer.map((s) => ({ name: s.manufacturer, value: s.n })))}
            <div style="height:16px"></div>
            <h3 class="muted" style="margin-bottom:9px">Status</h3>
            ${barChart(data.byStatus.map((s) => ({ name: titleCase(s.status), value: s.n })))}
          </div>
        </div>

        <div class="card">
          <div class="card-head"><h2>Latest portal activity</h2>
            <div class="actions"><a class="btn btn-sm" href="#/audit">Activity log</a></div></div>
          <div class="card-body flush">
            ${data.recentActivity.length ? `
            <div class="table-wrap"><table class="data"><tbody>
              ${data.recentActivity.map((a) => `
                <tr>
                  <td>
                    <div class="row-stack">
                      <span class="primary-cell">${esc(describeAction(a.action))}</span>
                      <span class="sub-cell">${esc(a.entity_label || '')}</span>
                    </div>
                  </td>
                  <td class="small faint nowrap" style="text-align:right">
                    ${esc(a.actor)}<br>${esc(relTime(a.ts))}
                  </td>
                </tr>`).join('')}
            </tbody></table></div>` : '<div class="empty"><p>Nothing recorded yet.</p></div>'}
          </div>
        </div>
      </div>`;

    root.addEventListener('click', async (event) => {
      const go = event.target.closest('[data-go]');
      if (go) { location.hash = go.dataset.go; return; }

      const scope = event.target.closest('[data-scope]');
      if (scope) { store.setScope(scope.dataset.scope); return; }

      if (event.target.closest('[data-act=refresh]')) {
        window.dispatchEvent(new CustomEvent('portal:refresh'));
        return;
      }
      if (event.target.closest('[data-act=assign]')) {
        if (await assignDialog({})) window.dispatchEvent(new CustomEvent('portal:refresh'));
      }
    });
  },
};

/** Combined "go and look at this" list: low disk, low toner, failed scans. */
function attentionList(data) {
  const rows = [];

  for (const a of data.lowDiskAssets) {
    rows.push({
      go: `#/assets/${a.id}`,
      title: a.name,
      sub: `${fmtBytes(a.disk_free_bytes)} free of ${fmtBytes(a.disk_total_bytes)}`,
      badge: `<span class="badge ${a.free_percent <= 10 ? 'danger' : 'warn'}">${a.free_percent}% free</span>`,
      code: a.location_code,
    });
  }
  for (const s of data.lowSupplies) {
    rows.push({
      go: `#/assets/${s.id}`,
      title: s.name,
      sub: s.supply,
      badge: `<span class="badge ${s.percent <= 10 ? 'danger' : 'warn'}">${s.percent}% toner</span>`,
      code: s.location_code,
    });
  }

  if (!rows.length) {
    return '<div class="empty"><h3>Nothing needs attention</h3><p>No low disk space and no low consumables.</p></div>';
  }

  return `<div class="table-wrap"><table class="data"><tbody>
    ${rows.slice(0, 12).map((r) => `
      <tr class="clickable" data-go="${r.go}">
        <td>
          <div class="row-stack">
            <span class="primary-cell">${esc(r.title)}</span>
            <span class="sub-cell">${esc(r.sub)}</span>
          </div>
        </td>
        <td><span class="pill-loc">${esc(r.code || '')}</span></td>
        <td style="text-align:right">${r.badge}</td>
      </tr>`).join('')}
  </tbody></table></div>`;
}

function describeAction(action) {
  const map = {
    'user.create': 'User added',
    'user.update': 'User updated',
    'user.delete': 'User deleted',
    'user.unlock_fields': 'User fields unpinned',
    'asset.create': 'Asset added',
    'asset.update': 'Asset updated',
    'asset.delete': 'Asset deleted',
    'asset.unlock_fields': 'Asset fields unpinned',
    'assignment.create': 'Asset assigned',
    'assignment.update': 'Assignment edited',
    'assignment.end': 'Asset released',
    'assignment.delete': 'Assignment deleted',
    'location.create': 'Location added',
    'location.update': 'Location updated',
    'location.delete': 'Location deleted',
    'sync.run': 'Directory sync',
    'sync.import': 'Inventory imported',
    'sync.failed': 'Directory sync failed',
    'scan.run': 'Network scan',
    'scan.failed': 'Network scan failed',
    'scan.cancel': 'Scan cancelled',
    'scan_target.create': 'Scan target added',
    'scan_target.update': 'Scan target updated',
    'scan_target.delete': 'Scan target deleted',
    'credential.create': 'Scan credential added',
    'credential.update': 'Scan credential updated',
    'credential.delete': 'Scan credential deleted',
    'auth.login': 'Signed in',
    'auth.logout': 'Signed out',
    'auth.login_failed': 'Failed sign-in',
    'account.create': 'Portal account created',
    'account.update': 'Portal account updated',
    'account.delete': 'Portal account deleted',
    'password.change': 'Password changed',
  };
  return map[action] || titleCase(String(action).replace('.', ' '));
}
