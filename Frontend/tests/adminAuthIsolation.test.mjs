import test from 'node:test';
import assert from 'node:assert/strict';

// Minimal browser globals stub before importing adminAuth.js
function createStorageMock(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    getItem(key) {
      return store.has(key) ? store.get(key) : null;
    },
    setItem(key, value) {
      store.set(key, String(value));
    },
    removeItem(key) {
      store.delete(key);
    },
    clear() {
      store.clear();
    },
    snapshot() {
      return Object.fromEntries(store.entries());
    },
  };
}

const dispatchedEvents = [];
globalThis.CustomEvent = class CustomEvent {
  constructor(type, init = {}) {
    this.type = type;
    this.detail = init.detail;
  }
};
globalThis.window = {
  dispatchEvent(evt) {
    dispatchedEvents.push(evt);
    return true;
  },
};

const localStorageMock = createStorageMock();
globalThis.localStorage = localStorageMock;

const {
  ADMIN_AUTH_ERROR_EVENT,
  ADMIN_TOKEN_KEY,
  ADMIN_REFRESH_TOKEN_KEY,
  ADMIN_USER_KEY,
  fetchCurrentAdminStatus,
  getCurrentAdmin,
  logoutAdminApi,
  listIndustryFiles,
} = await import('../src/lib/adminAuth.js');

function seedBothPortals() {
  dispatchedEvents.length = 0;
  localStorageMock.clear();
  localStorageMock.setItem(ADMIN_TOKEN_KEY, 'admin-jwt-token');
  localStorageMock.setItem(ADMIN_REFRESH_TOKEN_KEY, 'legacy-admin-refresh');
  localStorageMock.setItem(ADMIN_USER_KEY, JSON.stringify({ id: 1, email: 'shared@syllometry.test', role: 'admin' }));
  localStorageMock.setItem('supabase_token', 'user-sb-jwt');
  localStorageMock.setItem('supabase_refresh_token', 'user-sb-refresh');
  localStorageMock.setItem('syllo_user', JSON.stringify({ id: 'uid-1', email: 'shared@syllometry.test' }));
  localStorageMock.setItem('supabase_auth_session', JSON.stringify({ access_token: 'user-sb-jwt' }));
}

function assertUserStorageIntact() {
  assert.equal(localStorageMock.getItem('supabase_token'), 'user-sb-jwt');
  assert.equal(localStorageMock.getItem('supabase_refresh_token'), 'user-sb-refresh');
  assert.ok(localStorageMock.getItem('syllo_user')?.includes('shared@syllometry.test'));
  assert.ok(localStorageMock.getItem('supabase_auth_session')?.includes('user-sb-jwt'));
}

test('503 transient backend error preserves admin and user sessions', async () => {
  seedBothPortals();
  globalThis.fetch = async () => new Response(JSON.stringify({ detail: 'Temporarily unavailable' }), {
    status: 503,
    headers: { 'Content-Type': 'application/json' },
  });

  const statusRes = await fetchCurrentAdminStatus('admin-jwt-token');
  assert.equal(statusRes.status, 'transient_error');
  assert.equal(statusRes.httpStatus, 503);

  // Mid-session API call returning 503 must not emit ADMIN_AUTH_ERROR_EVENT or clear storage
  await assert.rejects(() => listIndustryFiles(), (err) => err.status === 503);
  assert.equal(dispatchedEvents.length, 0);
  assert.equal(localStorageMock.getItem(ADMIN_TOKEN_KEY), 'admin-jwt-token');
  assert.ok(localStorageMock.getItem(ADMIN_USER_KEY)?.includes('shared@syllometry.test'));
  assertUserStorageIntact();
});

test('unexpected 500 server error preserves admin session', async () => {
  seedBothPortals();
  globalThis.fetch = async () => new Response(JSON.stringify({ detail: 'Unexpected server error' }), {
    status: 500,
    headers: { 'Content-Type': 'application/json' },
  });

  const statusRes = await fetchCurrentAdminStatus('admin-jwt-token');
  assert.equal(statusRes.status, 'transient_error');
  assert.equal(statusRes.httpStatus, 500);
  assert.equal(dispatchedEvents.length, 0);
  assert.equal(localStorageMock.getItem(ADMIN_TOKEN_KEY), 'admin-jwt-token');
  assertUserStorageIntact();
});

test('network failure preserves admin frontend session', async () => {
  seedBothPortals();
  globalThis.fetch = async () => {
    throw new TypeError('Failed to fetch');
  };

  const statusRes = await fetchCurrentAdminStatus('admin-jwt-token');
  assert.equal(statusRes.status, 'transient_error');
  assert.equal(statusRes.httpStatus, 0);
  assert.equal(dispatchedEvents.length, 0);
  assert.equal(localStorageMock.getItem(ADMIN_TOKEN_KEY), 'admin-jwt-token');
  assert.ok(localStorageMock.getItem(ADMIN_USER_KEY));
  assertUserStorageIntact();
});

test('401 and 403 classify accurately and emit admin auth error without touching user storage', async () => {
  seedBothPortals();
  globalThis.fetch = async () => new Response(JSON.stringify({ detail: 'Expired admin JWT' }), {
    status: 401,
    headers: { 'Content-Type': 'application/json' },
  });

  const res401 = await fetchCurrentAdminStatus('admin-jwt-token');
  assert.equal(res401.status, 'unauthorized');
  assert.equal(await getCurrentAdmin('admin-jwt-token'), null);

  await assert.rejects(() => listIndustryFiles(), (err) => err.status === 401);
  assert.equal(dispatchedEvents.length, 1);
  assert.equal(dispatchedEvents[0].type, ADMIN_AUTH_ERROR_EVENT);
  assert.equal(dispatchedEvents[0].detail.status, 401);
  assertUserStorageIntact();

  // 403 rejected without affecting user auth
  dispatchedEvents.length = 0;
  globalThis.fetch = async () => new Response(JSON.stringify({ detail: 'Forbidden' }), {
    status: 403,
    headers: { 'Content-Type': 'application/json' },
  });

  const res403 = await fetchCurrentAdminStatus('admin-jwt-token');
  assert.equal(res403.status, 'forbidden');
  await assert.rejects(() => listIndustryFiles(), (err) => err.status === 403);
  assert.equal(dispatchedEvents.length, 1);
  assert.equal(dispatchedEvents[0].detail.status, 403);
  assertUserStorageIntact();
});

test('explicit admin logout clears only admin keys and leaves Supabase user storage untouched', async () => {
  seedBothPortals();
  globalThis.fetch = async () => new Response(JSON.stringify({ success: true }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });

  await logoutAdminApi();
  assert.equal(localStorageMock.getItem(ADMIN_TOKEN_KEY), null);
  assert.equal(localStorageMock.getItem(ADMIN_REFRESH_TOKEN_KEY), null);
  assert.equal(localStorageMock.getItem(ADMIN_USER_KEY), null);
  assertUserStorageIntact();
});
