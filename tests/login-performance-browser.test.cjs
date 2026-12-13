const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const test = require('node:test');
const { chromium } = require('playwright-core');
const root = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
const offline = source.includes('  const offlineLoginRequest =');

test('login real con 20000 facturas: escucha de inmediato, valida una vez y deja listas las operaciones antes del trabajo opcional', { timeout: 40000 }, async t => {
  const server = http.createServer((request, response) => {
    const name = new URL(request.url, 'http://local').pathname.slice(1);
    if (name === 'admin.html') {
      response.setHeader('Content-Type', 'text/html;charset=utf-8');
      response.end(fs.readFileSync(path.join(root, name), 'utf8').replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, ''));
    } else if (['style.css', 'menu-cards.css'].includes(name)) {
      response.setHeader('Content-Type', 'text/css'); response.end(fs.readFileSync(path.join(root, name)));
    } else { response.statusCode = 404; response.end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let browser;
  try {
    browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true });
    const page = await browser.newPage(), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('https://**/*', route => route.abort());
    await page.goto('http://127.0.0.1:' + server.address().port + '/admin.html');
    await page.addScriptTag({ path: path.join(root, 'sales-shift.js') });
    for (const name of ['lucide.min.js', 'qrcode.min.js']) await page.addScriptTag({ path: path.join(root, 'vendor', name) });
    const dbName = /const LOCAL_DATA_DB = "([^"]+)"/.exec(source)[1];
    const invoiceKey = /const INVOICE_STORAGE_KEY = "([^"]+)"/.exec(source)[1];
    await page.evaluate(async ({ dbName, invoiceKey, snapshotKey }) => {
      localStorage.setItem('la_licorera_17_supabase_bootstrap_v2_admin_staff', JSON.stringify({
        business: { business_name: 'Prueba', tips_enabled: false, accent_color: '#f05a28' },
        tables: [{ id: 'table-1', table_number: 1, table_name: 'Mesa 1', is_active: true }], categories: [], items: []
      }));
      localStorage.setItem(snapshotKey, JSON.stringify({ requests: [], sessions: [{
        id: 'open-tab', status: 'open', table_id: 'table-1', session_items: [{ id: 'line', quantity: 2, unit_price: 6000, status: 'served' }]
      }] }));
      const db = await new Promise(resolve => {
        const request = indexedDB.open(dbName, 1);
        request.onupgradeneeded = () => request.result.createObjectStore('records', { keyPath: 'key' });
        request.onsuccess = () => resolve(request.result);
      });
      await new Promise((resolve, reject) => {
        const tx = db.transaction('records', 'readwrite');
        tx.objectStore('records').put({ key: invoiceKey, revision: 1, value: Array.from({ length: 20000 }, (_, i) => ({
          id: 'old-' + i, sessionId: 'old-' + i, number: 'TN-' + i, createdAt: '2026-12-10T12:00:00Z', checkoutAccepted: true,
          totals: { total: 100, subtotal: 100 }, items: [{ item_name: 'Agua', quantity: 1, unit_price: 100 }], payments: [{ method: 'cash', amount: 100 }]
        })) });
        tx.oncomplete = resolve; tx.onabort = () => reject(tx.error);
      }); db.close();
      window.loginEvents = []; window.loginCalls = []; window.connected = false;
      const gate = name => new Promise(resolve => { window[name] = resolve; });
      window.dataGate = gate('releaseData'); window.authGate = gate('releaseAuth');
      window.setupGate = gate('releaseSetup'); window.pwaGate = gate('releasePwa');
      window.enrollmentGate = gate('releaseEnrollment');
      const worker = { postMessage(message, ports) { ports?.[0]?.postMessage({ ok: true, pending: 0, syncing: 0, confirmed: 0, failed: 0, conflict: 0, blockingRecords: [], counts: { pending: 0, syncing: 0 } }); } };
      const listeners = new Map();
      const sw = { controller: null, ready: window.pwaGate,
        addEventListener(type, handler) {
          if (type === 'message') window.workerMessage = handler;
          if (type === 'controllerchange') listeners.set(type, handler);
        },
        removeEventListener() {},
        register: () => window.pwaGate.then(() => {
          sw.controller = worker;
          listeners.get('controllerchange')?.();
          return { active: worker };
        }) };
      Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: sw });
      window.OfflineLoginReset = { recover: async () => ({ ok: true }), reset: async () => {
        throw new Error('A normal login must not rebuild browser storage');
      } };
      const nativeFetch = window.fetch;
      window.fetch = async (input, options) => {
        if (String(input).endsWith('/__tienda_napoles_login')) {
          loginEvents.push('enroll-start'); await enrollmentGate;
          const temporaryFailure = loginEvents.filter(event => event === 'enroll-start').length === 1;
          return Response.json({ ok: !temporaryFailure }, { status: temporaryFailure ? 503 : 200 });
        }
        return nativeFetch(input, options);
      };
    }, { dbName, invoiceKey, snapshotKey: /const OFFLINE_ADMIN_SNAPSHOT_KEY = "([^"]+)"/.exec(source)[1] });
    const code = source.replace(/webAppUrl:\s*"[^"]*"/, 'webAppUrl: ""')
      .replace('  const hydrateDurableLocalState = async () => {', '  const hydrateDurableLocalState = async () => { window.loginEvents.push("hydrate-start"); await window.dataGate;')
      .replace('if (!connect()) {', 'if (!window.loginTestConnect()) {')
      .replace('  return { init };', '  return { init, state };')
      .replace('document.addEventListener("DOMContentLoaded", App.init);', 'window.loginPerfApi = App;');
    await page.addScriptTag({ content: code });
    await page.evaluate(() => {
      const user = { id: 'cashier', username: 'caja', role: 'boss', full_name: 'Caja', is_active: true };
      window.loginTestConnect = () => {
        connected = true;
        const channel = { on() { return this; }, subscribe() { return this; }, send: async () => 'ok' };
        loginPerfApi.state.sb = {
          setAuthToken() {}, channel: () => channel, removeChannel() {},
          rpc: async (name, payload) => {
            loginCalls.push(name);
            if (name === 'login') { await authGate; return { data: { token: 'validated-token', user } }; }
            if (name === 'getInitialSetupStatus') { await setupGate; return { data: { needs_initial_admin: false } }; }
            if (name === 'listUsers') return { data: [user] };
            if (name === 'getBootstrapData') return { data: { business: { business_name: 'Prueba', tips_enabled: false, accent_color: '#f05a28' },
              tables: [{ id: 'table-1', table_number: 1, table_name: 'Mesa 1', is_active: true }], categories: [], items: [] } };
            if (name === 'getAdminSnapshot') return { data: { requests: [], sessions: [], pos_features: {} } };
            return { data: null };
          },
          from() { const query = { then(resolve) { return Promise.resolve({ data: [] }).then(resolve); } };
            const fluent = new Proxy(query, { get(target, key) { return key === 'then' ? target.then : () => fluent; } });
            return fluent; }
        };
        return true;
      };
      window.startingAt = performance.now();
      window.startup = loginPerfApi.init();
      window.startup.catch(error => { window.startupError = error.message; });
    });
    await page.waitForFunction(() => window.connected, null, { timeout: 1500 });
    if (offline) {
      await page.evaluate(() => workerMessage({ data: { type: 'OFFLINE_QUEUE_FLUSHED' } }));
      await page.waitForTimeout(50);
      assert.equal(await page.evaluate(() => loginCalls.includes('getBootstrapData') || loginCalls.includes('getAdminSnapshot')), false,
        'Worker notifications must wait for the authenticated local state.');
    }
    await page.locator('#loginForm input[name="username"]').fill('caja');
    await page.locator('#loginForm input[name="pin"]').fill('1234');
    await page.locator('#loginForm button[type="submit"]').click();
    await page.waitForFunction(() => loginCalls.includes('login'), null, { timeout: 1500 });
    await page.evaluate(() => document.querySelector('#loginForm').dispatchEvent(new Event('submit', { cancelable: true })));
    assert.equal(await page.evaluate(() => document.body.classList.contains('admin-authenticated')), false);
    await page.evaluate(() => { window.acceptedAt = performance.now(); releaseAuth(); });
    await page.waitForFunction(() => loginPerfApi.state.currentUser?.id === 'cashier');
    await page.waitForFunction(() => loginEvents.includes('hydrate-start'));
    assert.equal(await page.evaluate(() => loginEvents.includes('enroll-start')), false);
    assert.equal(await page.evaluate(() => loginPerfApi.state.adminStartupPending), true);
    assert.equal(await page.evaluate(() => document.body.classList.contains('admin-authenticated')), false);
    await page.evaluate(() => { window.dataReadyAt = performance.now(); releaseData(); });
    await page.waitForFunction(() => !loginPerfApi.state.adminStartupPending && loginPerfApi.state.invoiceHistory.length === 20000);
    await page.waitForFunction(() => document.querySelector('[data-admin-section].section-active'));
    const result = await page.evaluate(() => ({ localPort: location.port, dataToReadyMs: performance.now() - dataReadyAt,
      tables: document.querySelector('#metricTables')?.textContent, open: document.querySelector('#metricOpen')?.textContent,
      controlled: Boolean(navigator.serviceWorker.controller),
      history: loginPerfApi.state.invoiceHistory.length, loginRpcs: loginCalls.filter(name => name === 'login').length,
      setupRpcs: loginCalls.filter(name => name === 'getInitialSetupStatus').length,
      hydrations: loginEvents.filter(name => name === 'hydrate-start').length, events: [...loginEvents], error: window.startupError }));
    assert.equal(result.loginRpcs, 1); assert.equal(result.setupRpcs, offline ? 1 : 0); assert.equal(result.hydrations, 1);
    assert.equal(result.error, undefined);
    assert.equal(result.controlled, false, 'The panel is ready while service worker registration is still pending');
    assert.equal(result.tables, '1'); assert.equal(result.open, '1');
    if (offline) await page.waitForFunction(() => loginEvents.includes('enroll-start'));
    await page.evaluate(() => { releaseSetup(); releasePwa(); releaseEnrollment(); });
    await page.evaluate(() => startup);
    await page.waitForFunction(() => loginCalls.includes('getAdminSnapshot') && document.querySelector('#metricOpen')?.textContent === '0');
    await page.waitForFunction(() => loginEvents.filter(event => event === 'enroll-start').length === 2);
    assert.equal(await page.locator('.system-modal.error').count(), 0, 'Transient local enrollment failure stays off the POS UI');
    assert.deepEqual(errors, []);
    t.diagnostic(JSON.stringify({ project: offline ? 'offline' : 'bca', ...result }));
  } finally { await browser?.close(); await new Promise(resolve => server.close(resolve)); }
});
