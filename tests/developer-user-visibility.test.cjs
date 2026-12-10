const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');

const source = fs.readFileSync(path.join(__dirname, '../app.js'), 'utf8');
const section = (start, end) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));
const boss = { id: 'business-boss', full_name: 'Business Boss', username: 'business', role: 'boss', is_active: true, permissions: [] };
const developer = { id: 'support-account', full_name: 'Support Account', username: 'support', role: 'boss', is_active: true, permissions: [], is_developer: true };
const waiter = { id: 'staff-account', full_name: 'Staff Account', username: 'staff', role: 'waiter', is_active: true };
const ordinaryAdmin = { id: 'manager-account', full_name: 'Manager Account', username: 'manager', role: 'admin', is_active: true, permissions: ['inventory'] };
const clone = value => JSON.parse(JSON.stringify(value));

function harness(actor = boss) {
  const stored = new Map(), calls = [], copied = [], forgotten = [], confirmations = [];
  const form = { user_id: { value: '' }, full_name: { value: 'Staff Updated' }, username: { value: 'staff' }, pin: { value: '4567' }, role: { value: 'waiter' }, is_active: { checked: true }, querySelector: () => null, reset() {}, scrollIntoView() {} };
  const list = { innerHTML: '' }, badge = { innerHTML: '' };
  const state = { currentUser: clone(actor), authToken: 'test-session', users: clone([boss, developer, waiter, ordinaryAdmin]), userCredentialPins: { [developer.id]: '1234', [waiter.id]: '4567' }, syncFresh: {} };
  stored.set('users', JSON.stringify(state.users));
  let remote = clone([boss, waiter, ordinaryAdmin]), networkError = null;
  state.sb = { rpc: async (name, payload) => { calls.push({ name, payload }); if (networkError) throw networkError; return { data: name === 'listUsers' ? remote : name === 'deleteUser' ? { deleted: true } : { ...state.users.find(user => user.id === payload.id), ...payload } }; } };
  const context = vm.createContext({
    state, URL, ADMIN_SECTION_KEYS: ['dashboard', 'service', 'accounts', 'tips', 'inventory', 'movements', 'income', 'assistant', 'menu', 'brand'],
    USER_LIST_CACHE_KEY: 'users', USER_CREDENTIALS_CACHE_KEY: 'pins', ADMIN_USER_CACHE_KEY: 'current',
    localStorage: { setItem: (key, value) => stored.set(key, value) },
    persistDurableJson: (key, value) => stored.set(key, JSON.stringify(value)),
    readLocalJson: () => JSON.parse(stored.get('users') || '[]'),
    navigator: { clipboard: { writeText: async value => copied.push(value) } }, location: { href: 'https://example.test/admin.html' },
    $: selector => selector === '#usersList' ? list : selector === '#usersCountBadge' ? badge : selector === '#userForm' ? form : null,
    $$: () => [], icon: () => '', escapeHTML: value => String(value || ''), emptyState: () => 'empty', refreshIcons() {}, toast() {},
    applyCurrentUser() {}, showAdminSection() {}, firstAllowedAdminSection: () => 'dashboard', updateGlobalSyncStatus() {},
    askForConfirmation: async value => { confirmations.push(value); return true; },
    forgetOfflineLogin: async username => forgotten.push(username), uid: () => 'new-user'
  });
  const roleCode = source.includes('  const normalizedUserPermissions =')
    ? section('  const isBoss =', '  const syncAdminSectionAccess =')
    : section('  const isBoss =', '  const requiredSyncDomains =') + ';const canDeleteRecords = () => isBoss();';
  vm.runInContext(roleCode + section('  const sortUsers =', '  const logoutAdmin =') + ';globalThis.api = {mergeUsers, persistUsersCache, persistUserCredentialPins, loadUsers, renderUsers, shareUserCredentials, toggleUserAccess, saveUser, editUser, deleteUser, canAccessAdminSection, isBoss};', context);
  return { api: context.api, state, form, list, badge, stored, calls, copied, forgotten, confirmations, remote: value => { remote = value; }, fail: () => { networkError = Error('offline'); } };
}

test('cached merges hide every developer duplicate and preserve ordinary accounts', () => {
  const h = harness();
  const merged = h.api.mergeUsers(h.state.users, [{ ...developer, is_developer: undefined }]);
  assert.deepEqual(Array.from(merged, user => user.id), ['business-boss', 'manager-account', 'staff-account']);
  assert.equal(h.state.userCredentialPins[developer.id], undefined);
  assert.equal(h.state.userCredentialPins[waiter.id], '4567');
});

test('render and count exclude stale hidden rows for an ordinary boss', () => {
  const h = harness(); h.api.renderUsers();
  assert.doesNotMatch(h.list.innerHTML, /Support Account|support-account/);
  assert.match(h.badge.innerHTML, /3 usuarios/);
  assert.match(h.list.innerHTML, /Manager Account|Staff Account/);
});

test('a developer sees all users with the existing full boss access', () => {
  const h = harness(developer); h.api.renderUsers();
  assert.match(h.list.innerHTML, /Support Account/);
  assert.match(h.badge.innerHTML, /4 usuarios/);
  assert.equal(h.api.isBoss(), true);
  for (const section of ['dashboard', 'inventory', 'income', 'brand', 'users']) assert.equal(h.api.canAccessAdminSection(section), true);
});

test('offline developer identity comes from the authenticated current user when shared cache excludes it', async () => {
  const h = harness(developer);
  h.state.users = clone([boss, waiter, ordinaryAdmin]);
  h.stored.set('users', JSON.stringify(h.state.users));
  h.fail(); await h.api.loadUsers();
  assert.equal(h.state.users.some(user => user.id === developer.id && user.is_developer === true), true);
  assert.equal(h.api.canAccessAdminSection('users'), true);
  assert.equal(JSON.parse(h.stored.get('users')).some(user => user.is_developer), false);
});

test('developer rows and PIN never enter shared user caches', () => {
  const h = harness(developer); h.api.persistUsersCache(); h.api.persistUserCredentialPins();
  assert.equal(JSON.parse(h.stored.get('users')).some(user => user.is_developer), false);
  assert.deepEqual(JSON.parse(h.stored.get('pins')), { 'staff-account': '4567' });
});

test('offline list fallback hides developers without losing ordinary accounts or permissions', async () => {
  const h = harness(); h.fail(); await h.api.loadUsers();
  assert.deepEqual(Array.from(h.state.users, user => user.id).sort(), ['business-boss', 'manager-account', 'staff-account']);
  assert.deepEqual(clone(h.state.users.find(user => user.id === ordinaryAdmin.id).permissions), ['inventory']);
});

test('online lists also reject flagged rows returned by stale data', async () => {
  const h = harness(); h.remote(clone([boss, developer, waiter, ordinaryAdmin])); await h.api.loadUsers();
  assert.equal(h.state.users.some(user => user.id === developer.id), false);
  assert.equal(h.state.users.length, 3);
});

for (const actor of [boss, ordinaryAdmin, waiter]) {
  test(`reading a stale cache removes developer rows from shared storage for ${actor.role}`, async () => {
    const h = harness(actor); h.fail(); await h.api.loadUsers();
    assert.equal(JSON.parse(h.stored.get('users')).some(user => user.is_developer), false);
    assert.equal(JSON.parse(h.stored.get('users')).some(user => user.id === waiter.id), true);
  });
}

for (const action of ['edit', 'toggle', 'delete', 'share', 'save', 'unknown-save']) {
  test(`ordinary boss cannot ${action} a hidden target from stale/manual ID`, async () => {
    const h = harness();
    if (action === 'edit') h.api.editUser(developer.id);
    if (action === 'toggle') await h.api.toggleUserAccess(developer.id, false, {});
    if (action === 'delete') await h.api.deleteUser(developer.id);
    if (action === 'share') await h.api.shareUserCredentials(developer.id);
    if (action === 'save' || action === 'unknown-save') {
      h.form.user_id.value = developer.id;
      if (action === 'unknown-save') h.state.users = [clone(boss)];
      await h.api.saveUser(h.form);
    }
    assert.equal(h.calls.length, 0);
    assert.equal(h.confirmations.length, 0);
    assert.equal(h.copied.length, 0);
    if (action === 'edit') assert.equal(h.form.user_id.value, '');
    assert.equal(h.forgotten.length, 0);
  });
}

test('developer PIN changes are accepted without retaining plaintext sharing credentials', async () => {
  const h = harness(developer);
  h.form.user_id.value = developer.id; h.form.role.value = 'boss';
  await h.api.saveUser(h.form);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].payload.pin, '4567');
  assert.equal(h.state.userCredentialPins[developer.id], undefined);
  assert.equal(h.state.currentUser.role, 'boss');
  assert.equal(h.state.currentUser.is_developer, true);
});

test('ordinary account saving and credential sharing preserve existing behavior', async () => {
  const h = harness(); h.form.user_id.value = waiter.id;
  await h.api.saveUser(h.form); await h.api.shareUserCredentials(waiter.id);
  assert.equal(h.calls.length, 1);
  assert.equal(h.state.userCredentialPins[waiter.id], '4567');
  assert.match(h.copied[0], /Usuario: staff/);
  assert.match(h.copied[0], /PIN: 4567/);
});

test('ordinary manager and waiter keep their existing section permissions', () => {
  const manager = harness(ordinaryAdmin), staff = harness(waiter);
  assert.equal(manager.api.canAccessAdminSection('inventory'), true);
  assert.equal(manager.api.canAccessAdminSection('users'), false);
  assert.equal(manager.api.canAccessAdminSection('income'), false);
  assert.equal(staff.api.canAccessAdminSection('service'), true);
  assert.equal(staff.api.canAccessAdminSection('users'), false);
});

function developerLoginHarness(online, localStatus = 'ok', acceptedOnline = true) {
  const calls = [], shared = new Map(), sessionStorage = new Map();
  const form = { username: { value: developer.username }, pin: { value: '4567' }, querySelector: () => ({}), addEventListener: (_name, submit) => { form.submit = submit; } };
  const state = { authToken: '', currentUser: null, offlineLoginPending: false, offlineLoginPin: '', offlineLoginUsername: '', offlineLoginNextRetryAt: 0 };
  state.sb = { setAuthToken() {}, rpc: async name => ({ data: name === 'getInitialSetupStatus' ? { needs_initial_admin: false } : acceptedOnline ? { token: 'renewed-token', user: clone(developer) } : null }) };
  const context = vm.createContext({
    state, navigator: { onLine: online },
    localStorage: { getItem: key => shared.get(key), setItem: (key, value) => shared.set(key, value), removeItem: key => shared.delete(key) },
    sessionStorage: { getItem: key => sessionStorage.get(key), setItem: (key, value) => sessionStorage.set(key, value), removeItem: key => sessionStorage.delete(key) },
    fetch: async (_url, options) => { const payload = JSON.parse(options.body); calls.push(payload); return { ok: true, json: async () => payload.action === 'verify' ? { status: localStatus, token: 'local-token', user: clone(developer) } : { ok: true } }; },
    dbQuiet: async result => (await result).data,
    $: selector => selector === '#loginForm' ? form : { textContent: '', hidden: false },
    $$: () => [], setLoading() {}, applyCurrentUser() {}, refreshIcons() {}, toast() {}, icon: () => '', reportNetworkStatus() {},
    synchronizeAfterReconnect: async () => true, window: { clearTimeout() {}, setTimeout: (callback, delay) => { if (delay !== 8000) callback(); return 1; } }, location: { reload() {} }
  });
  vm.runInContext(section('  const ADMIN_USER_CACHE_KEY =', '  const sortUsers =') + ';globalThis.login = {waitForAdminLogin, refreshOfflineLogin};', context);
  return { state, context, form, calls, shared };
}

test('authorized offline developer login preserves its flag and renews through ordinary online authentication', async () => {
  const h = developerLoginHarness(false), pending = h.context.login.waitForAdminLogin();
  await new Promise(setImmediate); await h.form.submit({ preventDefault() {} }); await pending;
  assert.equal(h.state.currentUser.is_developer, true);
  assert.equal(h.state.currentUser.role, 'boss');
  assert.equal(h.state.authToken, 'local-token');
  assert.equal(h.state.offlineLoginPending, true);
  h.context.navigator.onLine = true;
  assert.equal(await h.context.login.refreshOfflineLogin(), true);
  assert.equal(h.state.authToken, 'renewed-token');
  assert.equal(h.state.currentUser.is_developer, true);
  assert.equal(h.state.offlineLoginPin, '');
  assert.equal(h.calls.findLast(call => call.action === 'enroll').user.is_developer, true);
  assert.equal(h.shared.has('pins'), false);
});

test('developer login still requires an authorized local credential or accepted online PIN', async () => {
  for (const [online, localStatus, acceptedOnline] of [[false, 'missing', true], [false, 'invalid', true], [true, 'ok', false]]) {
    const h = developerLoginHarness(online, localStatus, acceptedOnline);
    void h.context.login.waitForAdminLogin(); await new Promise(setImmediate); await h.form.submit({ preventDefault() {} });
    assert.equal(h.state.currentUser, null);
    assert.equal(h.state.authToken, '');
    if (online) assert.equal(h.calls.some(call => call.action === 'verify'), false);
  }
});
