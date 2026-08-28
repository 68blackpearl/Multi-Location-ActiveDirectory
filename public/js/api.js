// Thin wrapper over fetch. Every non-2xx response becomes a thrown Error
// carrying the server's message, so views can just try/catch.

async function request(method, url, body) {
  const options = {
    method,
    headers: { Accept: 'application/json' },
    credentials: 'same-origin',
  };
  if (body !== undefined) {
    options.headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(body);
  }

  let response;
  try {
    response = await fetch(url, options);
  } catch {
    throw Object.assign(new Error('Could not reach the portal server. Is it still running?'), { status: 0 });
  }

  if (response.status === 401 && !url.endsWith('/auth/login')) {
    window.dispatchEvent(new CustomEvent('portal:signed-out'));
    throw Object.assign(new Error('Your session has expired. Please sign in again.'), { status: 401 });
  }

  const isJson = (response.headers.get('content-type') || '').includes('application/json');
  const payload = isJson ? await response.json().catch(() => null) : null;

  if (!response.ok) {
    const error = new Error((payload && payload.error) || `Request failed (${response.status})`);
    error.status = response.status;
    error.payload = payload;
    throw error;
  }
  return payload;
}

export const api = {
  get:  (url) => request('GET', url),
  post: (url, body) => request('POST', url, body ?? {}),
  put:  (url, body) => request('PUT', url, body ?? {}),
  del:  (url) => request('DELETE', url),

  /* auth */
  me:        () => request('GET', '/api/auth/me'),
  login:     (username, password) => request('POST', '/api/auth/login', { username, password }),
  logout:    () => request('POST', '/api/auth/logout', {}),
  setPassword: (current_password, new_password) =>
    request('POST', '/api/auth/password', { current_password, new_password }),

  /* domain objects */
  locations:  () => request('GET', '/api/locations'),
  dashboard:  (query = '') => request('GET', `/api/dashboard${query}`),
  users:      (query = '') => request('GET', `/api/users${query}`),
  user:       (id) => request('GET', `/api/users/${id}`),
  assets:     (query = '') => request('GET', `/api/assets${query}`),
  asset:      (id) => request('GET', `/api/assets/${id}`),
  software:   (query = '') => request('GET', `/api/software${query}`),
  assignments:(query = '') => request('GET', `/api/assignments${query}`),
  audit:      (query = '') => request('GET', `/api/admin/audit${query}`),
  syncRuns:   (query = '') => request('GET', `/api/admin/sync/runs${query}`),
  accounts:   () => request('GET', '/api/admin/accounts'),
};

/** Trigger a CSV download without navigating away from the app. */
export function download(url) {
  const link = document.createElement('a');
  link.href = url;
  link.rel = 'noopener';
  document.body.appendChild(link);
  link.click();
  link.remove();
}
