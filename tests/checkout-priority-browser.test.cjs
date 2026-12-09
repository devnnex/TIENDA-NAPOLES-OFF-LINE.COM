const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const test = require('node:test');
const { chromium } = require('playwright-core');
const root = path.resolve(__dirname, '..');

test('clic real con 20000 facturas y cuentas largas: abre antes de IndexedDB e imprime solo el cobro confirmado', { timeout: 120000 }, async t => {
  const server = http.createServer((request, response) => {
    const name = new URL(request.url, 'http://local').pathname.slice(1) || 'admin.html';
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
    const context = await browser.newContext(), page = await context.newPage(), errors = [], results = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('https://**/*', route => route.fulfill({ status: 503, body: 'no-production-network' }));
    await page.goto('http://127.0.0.1:' + server.address().port + '/admin.html');
    await page.addScriptTag({ path: path.join(root, 'sales-shift.js') });
    // Hold the actual hydration boundary to reproduce slow storage deterministically.
    // All form validation, inventory, IDB transactions and closing code remain real.
    const source = fs.readFileSync(path.join(root, 'app.js'), 'utf8')
      .replace(/webAppUrl:\s*"[^"]*"/, 'webAppUrl: ""')
      .replace('  const hydrateDurableKey = async (key) => {', '  const hydrateDurableKey = async (key) => { if (window.testHydrationGate) await window.testHydrationGate;')
      .replace('  return { init };', '  return { init, state, bindAdmin, openPaymentDialog };')
      .replace('document.addEventListener("DOMContentLoaded", App.init);', 'window.priorityApi = App;');
    await page.addScriptTag({ content: source });
    await page.evaluate(() => {
      document.body.classList.add('admin-authenticated');
      window.pulses = []; window.prints = 0; window.closes = 0; window.clickedAt = 0;
      window.open = () => ({ closed: false, document: { open() {}, write() {}, close() {} },
        requestAnimationFrame(fn) { fn(); }, focus() {}, print() { prints++; }, close() {} });
      window.posCashDrawer = { open: async () => { pulses.push(performance.now()); return true; } };
      document.addEventListener('click', event => {
        if (event.target.closest('#paymentForm button[type="submit"]')) window.clickedAt = performance.now();
      }, true);
      const state = priorityApi.state;
      const history = Array.from({ length: 20000 }, (_, i) => ({ id: 'past-' + i, sessionId: 'past-' + i, number: 'TN-past-' + i,
        createdAt: '2026-12-09T12:00:00Z', checkoutAccepted: true, reportConfirmedAt: '2026-12-09T12:00:00Z',
        totals: { subtotal: 1, total: 1 }, payments: [{ method: 'cash', amount: 1 }], items: [{ item_name: 'Anterior', quantity: 1, unit_price: 1 }] }));
      Object.assign(state, { page: 'admin', currentUser: { id: 'boss', role: 'boss', full_name: 'Caja' }, authToken: 'test',
        business: { business_name: 'Napoles', tips_enabled: false }, activeAdminSection: 'service',
        tables: [{ id: 'table', table_name: 'Mesa 1', table_number: 1, is_active: true }], sessions: [],
        items: [{ id: 'product', name: 'Agua', price: 1, is_available: true }],
        inventoryMeta: { product: { stock: 100000, costPrice: 0 } }, invoiceHistory: history,
        incomeReport: { records: [], filters: {}, totalRecords: 0, pendingCount: 0 }, posFeatures: { abonos: true }, requests: [] });
      state.sb = {
        rpc: async (name, payload) => {
          if (name === 'replay_table_session_change') { closes++; return { data: { session: { id: payload.p_session_id, ...payload.p_patch } } }; }
          return { data: { ok: true } };
        },
        from() { return { update() { return this; }, eq() { return this; }, select() { return this; },
          then(resolve) { return Promise.resolve({ data: [] }).then(resolve); } }; }
      };
      priorityApi.bindAdmin();
    });
    let soldUnits = 0;
    for (const [index, channel, action, lines] of [[0, 'table', 'save', 1500], [1, 'walk_in', 'print', 1500], [2, 'table', 'save', 1000], [3, 'walk_in', 'save', 1000]]) {
      const id = channel === 'walk_in' ? 'walk-in-load-' + index : 'table-load-' + index;
      await page.evaluate(({ id, channel, lines }) => {
        window.testHydrationGate = new Promise(resolve => { window.releaseHydration = resolve; });
        const session = { id, table_id: channel === 'table' ? 'table' : null, sale_channel: channel, local_only: channel === 'walk_in',
          status: 'open', session_items: Array.from({ length: lines }, (_, i) => ({ id: id + '-line-' + i, menu_item_id: 'product',
            item_name: 'Agua', quantity: 1, unit_price: 1, status: 'served' })) };
        priorityApi.state.sessions = [session]; priorityApi.openPaymentDialog(id);
      }, { id, channel, lines });
      await page.locator('#paymentForm button[value="' + action + '"]').click();
      await page.waitForFunction(count => window.pulses.length === count, index + 1, { timeout: 2500 });
      const immediate = await page.evaluate(() => ({ pulses: pulses.length, deltaMs: pulses.at(-1) - clickedAt, invoices: priorityApi.state.invoiceHistory.length, prints, closes }));
      assert.equal(immediate.invoices, 20000 + index, 'El cajon ya recibio la orden aunque el almacenamiento siga detenido.');
      assert.equal(immediate.prints, index > 1 ? 1 : 0);
      await page.evaluate(() => { window.releaseHydration(); window.testHydrationGate = null; });
      await page.waitForFunction(count => priorityApi.state.invoiceHistory.length === count && !priorityApi.state.paymentProcessing,
        20001 + index, { timeout: 20000 });
      soldUnits += lines;
      const committed = await page.evaluate(id => ({ stock: priorityApi.state.inventoryMeta.product.stock,
        invoicesForAccount: priorityApi.state.invoiceHistory.filter(row => row.sessionId === id).length, prints,
        total: priorityApi.state.invoiceHistory.find(row => row.sessionId === id).totals.total }), id);
      assert.equal(committed.stock, 100000 - soldUnits);
      assert.equal(committed.invoicesForAccount, 1);
      assert.equal(committed.total, lines);
      assert.equal(committed.prints, index >= 1 ? 1 : 0);
      results.push({ channel, action, lines, clickToPulseMs: immediate.deltaMs, stock: committed.stock });
    }
    assert.deepEqual(errors, []);
    t.diagnostic(JSON.stringify({ history: 20000, consecutiveCheckouts: results }));
  } finally { await browser?.close(); await new Promise(resolve => server.close(resolve)); }
});
