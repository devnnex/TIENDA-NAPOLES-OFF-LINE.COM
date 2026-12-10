const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../app.js'), 'utf8');
const offline = source.includes('  const offlineLoginRequest =');
const section = (start, end) => {
  const a = source.indexOf(start), b = source.indexOf(end, a);
  assert.ok(a >= 0 && b > a, start); return source.slice(a, b);
};
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const settle = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
function harness() {
  const setup = deferred(), auth = deferred(), enrollment = deferred(), calls = [], timers = new Map();
  const user = { id: 'cashier', username: 'caja', role: 'boss', full_name: 'Caja', is_active: true };
  const state = { currentUser: null, authToken: '', offlineLoginPending: false };
  state.sb = { setAuthToken() {}, rpc(name, payload) {
    calls.push({ name, payload });
    if (name === 'getInitialSetupStatus') return setup.promise;
    if (name === 'login') return auth.promise;
    if (name === 'bootstrapFirstAdmin') return Promise.resolve({ data: { id: 'first-admin' } });
    return Promise.resolve({ data: null });
  } };
  const storage = new Map(), tabStorage = new Map();
  const store = values => ({ getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key) });
  const button = { disabled: false }, error = { textContent: '' };
  const form = { username: { value: 'caja' }, pin: { value: '1234' }, initialUsername: { value: 'primero' }, initialPin: { value: '4321' }, initialFullName: { value: 'Primero' },
    querySelector: () => button, addEventListener: (name, callback) => { form.submit = callback; } };
  const fields = { '#loginForm': form, '#loginError': error, '#loginSubmit': button };
  const context = vm.createContext({ state, Date, console,
    $: selector => fields[selector] || { hidden: false, textContent: '' }, $$: () => [],
    navigator: { onLine: true }, localStorage: store(storage), sessionStorage: store(tabStorage),
    window: { setTimeout(callback, delay) { const id = timers.size + 1; timers.set(id, { callback, delay }); return id; }, clearTimeout: id => timers.delete(id) },
    fetch: async (url, options) => { calls.push({ name: JSON.parse(options.body).action }); await enrollment.promise; return { ok: true, json: async () => ({ ok: true }) }; },
    dbQuiet: async query => { try { const result = await query; return result.error ? null : result.data; } catch { return null; } },
    setLoading() {}, applyCurrentUser() {}, refreshIcons() {}, icon: () => '', toast() {}, reportNetworkStatus() {}
  });
  vm.runInContext(section('  const ADMIN_USER_CACHE_KEY =', '  const sortUsers =')
    + ';globalThis.api={waitForAdminLogin,adminLoginRpc' + (offline ? ',startPendingOfflineEnrollment' : '') + '};', context);
  return { api: context.api, context, state, calls, timers, form, button, error, user, setup, auth, enrollment };
}

test('el formulario acepta el PIN sin esperar consultas auxiliares y valida antes de autorizar', async () => {
  const h = harness(); let loggedIn = false;
  const login = h.api.waitForAdminLogin().then(() => { loggedIn = true; });
  await settle(); assert.equal(typeof h.form.submit, 'function');
  const submitting = h.form.submit({ preventDefault() {} });
  await settle(); assert.equal(loggedIn, false); assert.equal(h.state.currentUser, null);
  assert.equal(h.calls.filter(call => call.name === 'login').length, 1);
  h.auth.resolve({ data: { token: 'accepted', user: h.user } });
  await submitting; await login;
  assert.equal(h.state.authToken, 'accepted');
  assert.equal(h.calls.filter(call => call.name === 'getInitialSetupStatus').length, offline ? 1 : 0);
  if (offline) {
    assert.equal(h.calls.some(call => call.name === 'enroll'), false, 'La preparacion local no bloquea la autenticacion.');
    h.api.startPendingOfflineEnrollment(); await settle();
    assert.equal(h.calls.filter(call => call.name === 'enroll').length, 1);
    h.api.startPendingOfflineEnrollment(); await settle();
    assert.equal(h.calls.filter(call => call.name === 'enroll').length, 1, 'El trabajo aplazado se consume una sola vez.');
  }
  h.enrollment.resolve(); h.setup.resolve({ data: { needs_initial_admin: false } }); await settle();
});

test('20 envios durante la validacion comparten un intento sin aumentar RPC de login', async () => {
  const h = harness(), login = h.api.waitForAdminLogin(); await settle();
  const attempts = Array.from({ length: 20 }, () => h.form.submit({ preventDefault() {} }));
  await settle(); assert.equal(h.calls.filter(call => call.name === 'login').length, 1);
  h.auth.resolve({ data: { token: 'accepted', user: h.user } });
  await Promise.all(attempts); await login;
  await h.form.submit({ preventDefault() {} });
  assert.equal(h.calls.filter(call => call.name === 'login').length, 1);
  h.setup.resolve({ data: { needs_initial_admin: false } });
});

test('rechazar el PIN no habilita el panel ni prepara una credencial local', async () => {
  const h = harness(); void h.api.waitForAdminLogin(); await settle();
  const attempt = h.form.submit({ preventDefault() {} });
  h.auth.resolve({ data: null, error: null }); await attempt;
  assert.equal(h.state.currentUser, null); assert.equal(h.state.authToken, ''); assert.equal(h.button.disabled, false);
  assert.equal(h.calls.some(call => call.name === 'enroll' || call.name === 'verify'), false);
  assert.match(h.error.textContent, /incorrectos/);
  h.setup.resolve({ data: { needs_initial_admin: false } });
});

test('la espera de autenticacion vence sin reintentar ni aceptar una respuesta tardia', async () => {
  const h = harness();
  const query = h.api.adminLoginRpc('login', { username: 'caja', pin: '1234' });
  const timeout = [...h.timers.values()].find(timer => timer.delay === 8000);
  assert.ok(timeout); timeout.callback();
  const result = await query; assert.equal(result.data, null); assert.match(result.error.message, /timeout/);
  h.auth.resolve({ data: { token: 'late-token', user: h.user } }); await settle();
  assert.equal(h.state.authToken, ''); assert.equal(h.state.currentUser, null);
  assert.equal(h.calls.filter(call => call.name === 'login').length, 1); assert.equal(h.timers.size, 0);
});

if (offline) {
  test('el primer administrador sigue requiriendo la confirmacion y la creacion del servidor', async () => {
    const h = harness(), login = h.api.waitForAdminLogin();
    h.setup.resolve({ data: { needs_initial_admin: true } }); await settle();
    const attempt = h.form.submit({ preventDefault() {} }); await settle();
    assert.equal(h.calls.filter(call => call.name === 'bootstrapFirstAdmin').length, 1);
    assert.equal(h.calls.find(call => call.name === 'login').payload.username, 'primero');
    h.auth.resolve({ data: { token: 'first', user: h.user } }); await attempt; await login;
  });
  test('cambiar o cerrar la sesion antes del trabajo aplazado impide preparar otra identidad', async () => {
    const h = harness(), login = h.api.waitForAdminLogin(); await settle();
    const attempt = h.form.submit({ preventDefault() {} });
    h.auth.resolve({ data: { token: 'accepted', user: h.user } }); await attempt; await login;
    h.state.authToken = ''; h.state.currentUser = null;
    h.api.startPendingOfflineEnrollment(); await settle();
    assert.equal(h.calls.some(call => call.name === 'enroll'), false);
    h.setup.resolve({ data: { needs_initial_admin: false } });
  });
  test('crear el primer administrador y fallar su login permite reintentar sin crearlo de nuevo', async () => {
    const h = harness(), login = h.api.waitForAdminLogin();
    h.setup.resolve({ data: { needs_initial_admin: true } }); await settle();
    const attempt = h.form.submit({ preventDefault() {} }); await settle();
    h.auth.resolve({ data: null, error: null }); await attempt;
    assert.equal(h.state.currentUser, null);
    const rpc = h.state.sb.rpc;
    h.state.sb.rpc = (name, payload) => {
      if (name !== 'login') return rpc(name, payload);
      h.calls.push({ name, payload }); return Promise.resolve({ data: { token: 'retry', user: h.user } });
    };
    h.form.username.value = 'primero';
    await h.form.submit({ preventDefault() {} }); await login;
    assert.equal(h.calls.filter(call => call.name === 'bootstrapFirstAdmin').length, 1);
    assert.equal(h.calls.filter(call => call.name === 'login').length, 2);
    assert.equal(h.state.authToken, 'retry');
  });
}
