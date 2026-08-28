// Boot, authentication gate and hash router.

import { $, $$, toast, modal, esc, initials, closeOpenModals } from './util.js';
import { api } from './api.js';
import { store } from './store.js';

import dashboard from './views/dashboard.js';
import users from './views/users.js';
import assets from './views/assets.js';
import software from './views/software.js';
import asset from './views/asset.js';
import scan from './views/scan.js';
import deploy from './views/deploy.js';
import agents from './views/agents.js';
import { groups, fields } from './views/organise.js';
import assignments from './views/assignments.js';
import locations from './views/locations.js';
import sync from './views/sync.js';
import accounts from './views/accounts.js';
import audit from './views/audit.js';

const ROUTES = {
  dashboard:   { title: 'Dashboard',          view: dashboard },
  assets:      { title: 'Assets',             view: assets },
  asset:       { title: 'Asset',              view: asset },
  software:    { title: 'Software',           view: software },
  groups:      { title: 'Asset groups',       view: groups },
  fields:      { title: 'Custom fields',      view: fields },
  agents:      { title: 'Agents',             view: agents },
  users:       { title: 'Users',              view: users },
  assignments: { title: 'Assignment history', view: assignments },
  scan:        { title: 'Network scanning',   view: scan },
  deploy:      { title: 'Software deployment', view: deploy },
  locations:   { title: 'Locations',          view: locations },
  sync:        { title: 'Directory sync',     view: sync },
  accounts:    { title: 'Portal accounts',    view: accounts, role: 'admin' },
  audit:       { title: 'Activity log',       view: audit },
};

/* ------------------------------------------------------------- theme --- */

function applyTheme(theme) {
  if (theme) document.documentElement.setAttribute('data-theme', theme);
  else document.documentElement.removeAttribute('data-theme');
}
applyTheme(localStorage.getItem('portal.theme'));

$('#theme-toggle').addEventListener('click', () => {
  const current = document.documentElement.getAttribute('data-theme');
  const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  const next = current ? (current === 'dark' ? 'light' : 'dark') : (prefersDark ? 'light' : 'dark');
  localStorage.setItem('portal.theme', next);
  applyTheme(next);
});

/* ------------------------------------------------------------- login --- */

const loginScreen = $('#login-screen');
const appShell = $('#app');

function showLogin(message) {
  appShell.classList.remove('ready');
  loginScreen.hidden = false;
  const box = $('#login-error');
  box.hidden = !message;
  box.textContent = message || '';
  $('#login-password').value = '';
  setTimeout(() => $('#login-username').focus(), 40);
}

$('#login-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = $('#login-submit');
  const original = button.textContent;
  button.disabled = true;
  button.innerHTML = '<span class="spinner"></span> Signing in…';
  try {
    const { user } = await api.login($('#login-username').value, $('#login-password').value);
    store.user = user;
    await startApp();
  } catch (err) {
    showLogin(err.message);
  } finally {
    button.disabled = false;
    button.textContent = original;
  }
});

window.addEventListener('portal:signed-out', () => {
  store.user = null;
  showLogin('Your session has expired. Please sign in again.');
});

/* --------------------------------------------------- password change --- */

async function forcePasswordChange() {
  await modal({
    title: 'Choose a new password',
    subtitle: 'This account is still using its temporary password.',
    body: `
      <div id="pw-error" class="inline-error" hidden></div>
      <div class="field required">
        <label for="pw-current">Current (temporary) password</label>
        <input id="pw-current" type="password" autocomplete="current-password">
      </div>
      <div class="field required">
        <label for="pw-new">New password</label>
        <input id="pw-new" type="password" autocomplete="new-password">
        <span class="help">At least 8 characters.</span>
      </div>
      <div class="field required">
        <label for="pw-confirm">Confirm new password</label>
        <input id="pw-confirm" type="password" autocomplete="new-password">
      </div>`,
    footer: '<button class="btn btn-primary" data-act="save" type="button">Set password</button>',
    onMount(root, close) {
      // No dismissal: the API refuses every other call until this is done.
      root.closest('.modal-backdrop').querySelector('.modal-head .close').remove();

      const save = root.querySelector('[data-act=save]');
      const error = root.querySelector('#pw-error');

      const submit = async () => {
        const current = root.querySelector('#pw-current').value;
        const next = root.querySelector('#pw-new').value;
        const confirm = root.querySelector('#pw-confirm').value;

        const fail = (message) => { error.hidden = false; error.textContent = message; };
        if (next.length < 8) return fail('The new password must be at least 8 characters long.');
        if (next !== confirm) return fail('The two new passwords do not match.');

        save.disabled = true;
        try {
          const result = await api.setPassword(current, next);
          store.user = result.user;
          toast('Password updated.');
          close(true);
        } catch (err) {
          fail(err.message);
          save.disabled = false;
        }
      };

      save.addEventListener('click', submit);
      root.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
    },
  });
}

async function changeOwnPassword() {
  await modal({
    title: 'Change your password',
    body: `
      <div id="pw-error" class="inline-error" hidden></div>
      <div class="field required"><label for="pw-current">Current password</label>
        <input id="pw-current" type="password" autocomplete="current-password"></div>
      <div class="field required"><label for="pw-new">New password</label>
        <input id="pw-new" type="password" autocomplete="new-password">
        <span class="help">At least 8 characters.</span></div>
      <div class="field required"><label for="pw-confirm">Confirm new password</label>
        <input id="pw-confirm" type="password" autocomplete="new-password"></div>`,
    footer: `
      <button class="btn" data-act="cancel" type="button">Cancel</button>
      <button class="btn btn-primary" data-act="save" type="button">Update password</button>`,
    onMount(root, close) {
      root.querySelector('[data-act=cancel]').addEventListener('click', () => close(false));
      const error = root.querySelector('#pw-error');
      root.querySelector('[data-act=save]').addEventListener('click', async (event) => {
        const next = root.querySelector('#pw-new').value;
        if (next !== root.querySelector('#pw-confirm').value) {
          error.hidden = false; error.textContent = 'The two new passwords do not match.'; return;
        }
        event.target.disabled = true;
        try {
          await api.setPassword(root.querySelector('#pw-current').value, next);
          toast('Password updated.');
          close(true);
        } catch (err) {
          error.hidden = false; error.textContent = err.message;
          event.target.disabled = false;
        }
      });
    },
  });
}

/* ---------------------------------------------------------- user menu --- */

$('#who').addEventListener('click', async () => {
  const choice = await modal({
    title: store.user.full_name || store.user.username,
    subtitle: `Signed in as ${store.user.username} · ${store.user.role}`,
    body: `
      <div class="stack" style="gap:8px">
        <button class="btn btn-block" data-act="password" type="button">Change my password</button>
        <button class="btn btn-block" data-act="logout" type="button">Sign out</button>
      </div>`,
    onMount(root, close) {
      root.querySelector('[data-act=password]').addEventListener('click', () => close('password'));
      root.querySelector('[data-act=logout]').addEventListener('click', () => close('logout'));
    },
  });

  if (choice === 'password') await changeOwnPassword();
  if (choice === 'logout') {
    await api.logout().catch(() => {});
    store.user = null;
    showLogin();
  }
});

/* ------------------------------------------------------------ router --- */

let currentRoute = null;

function parseHash() {
  const raw = (location.hash || '#/dashboard').replace(/^#\/?/, '');
  const [path, queryString] = raw.split('?');
  const segments = path.split('/').filter(Boolean);
  return {
    name: segments[0] || 'dashboard',
    params: segments.slice(1),
    query: Object.fromEntries(new URLSearchParams(queryString || '')),
  };
}

async function render() {
  if (!store.user) return;

  const route = parseHash();
  const entry = ROUTES[route.name];

  if (!entry) {
    location.hash = '#/dashboard';
    return;
  }
  if (entry.role && !store.can(entry.role)) {
    $('#view').innerHTML = `
      <div class="card"><div class="empty">
        <h3>Not available for your account</h3>
        <p>The ${esc(entry.title)} page needs the administrator role.</p>
      </div></div>`;
    return;
  }

  currentRoute = route;
  $('#page-title').textContent = entry.title;
  document.title = `${entry.title} · AD Inventory Portal`;

  for (const link of $$('#nav a')) {
    link.classList.toggle('active', link.dataset.route === route.name);
  }
  $('#sidebar').classList.remove('open');

  // Swap in a brand-new container so the delegated listeners each view binds
  // to its root die with the old node instead of piling up.
  const container = document.createElement('main');
  container.id = 'view';
  container.className = 'view';
  container.innerHTML = '<div class="skeleton" style="height:120px"></div>';
  $('#view').replaceWith(container);

  try {
    await entry.view.render(container, route);
  } catch (err) {
    if (err.status === 401) return;
    container.innerHTML = `<div class="card"><div class="card-body"><div class="inline-error">${esc(err.message)}</div></div></div>`;
  }
}

// A dialog belongs to the page that opened it. Navigating away - a sidebar
// link, the back button - dismisses it rather than leaving it stranded on top
// of the next page.
window.addEventListener('hashchange', () => {
  closeOpenModals();
  render();
});
window.addEventListener('portal:scope-changed', () => {
  refreshCounts();
  render();
});

/** Let views ask for a re-render after they change data. */
window.addEventListener('portal:refresh', () => {
  refreshCounts();
  render();
});

export function navigate(hash) {
  if (location.hash === hash) render();
  else location.hash = hash;
}
window.portalNavigate = navigate;

/* ------------------------------------------------------------ chrome --- */

$('#menu-toggle').addEventListener('click', () => $('#sidebar').classList.toggle('open'));

$('#location-scope').addEventListener('change', (event) => store.setScope(event.target.value));

const globalSearch = $('#global-search');
globalSearch.addEventListener('keydown', (event) => {
  if (event.key !== 'Enter') return;
  const term = globalSearch.value.trim();
  if (!term) return;
  const target = currentRoute && ['users', 'assets', 'software', 'assignments'].includes(currentRoute.name)
    ? currentRoute.name
    : 'assets';
  navigate(`#/${target}?q=${encodeURIComponent(term)}`);
});

document.addEventListener('keydown', (event) => {
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(event.target.tagName);
  if (event.key === '/' && !typing && store.user) {
    event.preventDefault();
    globalSearch.focus();
    globalSearch.select();
  }
});

async function refreshCounts() {
  try {
    const data = await api.dashboard(store.scope ? `?location_id=${store.scope}` : '');
    const set = (key, value) => {
      const node = $(`[data-count=${key}]`);
      if (node) node.textContent = value || '';
    };
    set('users', data.totals.users);
    set('assets', data.totals.assets);
    set('software', data.totals.softwareTitles);
  } catch { /* counts are cosmetic */ }
}

// A finished scan changes the numbers without changing the route.
window.addEventListener('portal:counts', refreshCounts);

function paintScopeSelect() {
  const select = $('#location-scope');
  select.innerHTML = store.locationOptions(store.scope, { includeBlank: true, blankLabel: 'All locations' });
  select.value = store.scope;
}

/* -------------------------------------------------------------- boot --- */

async function startApp() {
  if (store.user.must_change_pw) {
    await forcePasswordChange();
  }

  loginScreen.hidden = true;
  appShell.classList.add('ready');

  $('#who-name').textContent = store.user.full_name || store.user.username;
  $('#who-role').textContent = store.user.role;
  $('#who-avatar').textContent = initials(store.user.full_name || store.user.username);

  for (const link of $$('#nav a[data-admin-only]')) {
    link.hidden = !store.isAdmin;
  }

  await store.loadLocations();
  paintScopeSelect();
  window.addEventListener('portal:locations-changed', async () => {
    await store.loadLocations();
    paintScopeSelect();
  });

  refreshCounts();
  await render();
}

(async function boot() {
  try {
    const { user } = await api.me();
    store.user = user;
    await startApp();
  } catch {
    showLogin();
  }
})();
