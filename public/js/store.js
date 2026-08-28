// Shared client state: who is signed in, the known locations, and the
// site-wide location filter shown in the top bar.

import { api } from './api.js';

const ROLE_RANK = { viewer: 1, editor: 2, admin: 3 };

export const store = {
  user: null,
  locations: [],
  scope: localStorage.getItem('portal.scope') || '',   // '' = all locations

  can(role) {
    return (ROLE_RANK[this.user && this.user.role] || 0) >= (ROLE_RANK[role] || 0);
  },

  get isAdmin()  { return this.can('admin'); },
  get canEdit()  { return this.can('editor'); },

  locationName(id) {
    const found = this.locations.find((l) => l.id === Number(id));
    return found ? found.name : '';
  },

  /**
   * Which location a new record should default to.
   *
   * Never "whichever happens to be first in the list" - locations come back
   * sorted by name, so that would silently file everything under whichever
   * site is alphabetically first. Use the active site the user is scoped to,
   * else the oldest one, which is the primary site in practice.
   */
  defaultLocationId() {
    if (this.scope) return Number(this.scope);
    const active = this.locations.filter((l) => l.active);
    const pool = active.length ? active : this.locations;
    if (!pool.length) return null;
    return pool.reduce((oldest, l) => (l.id < oldest.id ? l : oldest), pool[0]).id;
  },

  async loadLocations() {
    this.locations = await api.locations();
    // A stale scope (deleted location) would silently filter everything away.
    if (this.scope && !this.locations.some((l) => String(l.id) === String(this.scope))) {
      this.setScope('');
    }
    return this.locations;
  },

  setScope(value) {
    this.scope = value || '';
    if (this.scope) localStorage.setItem('portal.scope', this.scope);
    else localStorage.removeItem('portal.scope');
    window.dispatchEvent(new CustomEvent('portal:scope-changed'));
  },

  /** Merge the global location scope into a view's own query parameters. */
  scoped(params = {}) {
    return this.scope ? { location_id: this.scope, ...params } : params;
  },

  /** Options markup for a <select> of locations. */
  locationOptions(selected, { includeBlank = false, blankLabel = 'All locations' } = {}) {
    const options = this.locations
      .filter((l) => l.active || String(l.id) === String(selected))
      .map((l) => `<option value="${l.id}" ${String(l.id) === String(selected) ? 'selected' : ''}>${
        l.name.replace(/</g, '&lt;')}${l.active ? '' : ' (inactive)'}</option>`);
    return (includeBlank ? `<option value="">${blankLabel}</option>` : '') + options.join('');
  },
};
