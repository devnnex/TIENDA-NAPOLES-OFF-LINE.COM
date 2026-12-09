const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const source = fs.readFileSync(path.join(__dirname, '../app.js'), 'utf8');
const block = (start, end) => {
  const a = source.indexOf(start), b = source.indexOf(end, a);
  assert.ok(a >= 0 && b > a, start);
  return source.slice(a, b);
};
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
function harness({ method = 'cash', stock = 10000, received = 1000, known = false, intent = false, lock = true } = {}) {
  const events = [], hydration = deferred(), closing = deferred(), device = deferred(), local = new Map();
  const session = { id: 'account', status: 'open', session_items: Array.from({ length: 1000 }, (_, i) => ({ id: 'line-' + i,
    menu_item_id: 'product', item_name: 'Producto', quantity: 1, unit_price: 1, status: 'served' })) };
  const state = { sessions: [session], invoiceHistory: Array.from({ length: 20000 }, (_, i) => ({ sessionId: 'past-' + i })),
    inventoryMeta: {}, inventoryMovements: [], authToken: 'staff-token', currentUser: { id: 'staff' }, activePaymentTotal: 1000,
    activePaymentBase: 1000, paymentProcessing: false };
  if (known) state.invoiceHistory.push({ sessionId: session.id });
  if (intent) local.set('napoles_checkout_intents_v1', { [session.id]: { invoice: { number: 'original' }, session, paid: 0, stage: 'prepared' } });
  const form = { session_id: { value: session.id }, cash_received: { value: received, focus() {} }, payment_reference: { value: '' } };
  const context = vm.createContext({ state, console, window: { open() { events.push('popup'); return { close() {} }; } },
    navigator: { onLine: false, locks: { request(name, options, run) { events.push('lock'); return Promise.resolve(run(lock ? {} : null)); } } },
    INVENTORY_STORAGE_KEY: 'inventory', INVOICE_STORAGE_KEY: 'invoices', INVENTORY_MOVEMENTS_STORAGE_KEY: 'movements', APPS_SCRIPT_OUTBOX_KEY: 'outbox',
    hydrateDurableKey: async () => { events.push('hydrate'); await hydration.promise; },
    readLocalJson: (key, fallback) => local.get(key) ?? fallback,
    persistDurableJson: async (key, value) => { events.push('persist'); local.set(key, value); return true; },
    flushDurableWrites: async () => true,
    $: () => ({ close() {}, dataset: {} }), $$: () => [],
    sessionPaid: () => 0, sessionTotals: row => ({ subtotal: row.session_items.length, total: row.session_items.length }),
    tipsEnabled: () => false, integerMoney: Number, currencyInputNumber: input => Number(input?.value || 0),
    paymentFromForm: () => ({ method, payments: [{ method, amount: 1000 }] }),
    paidInventoryPlan: () => [{ item: { id: 'product' }, quantity: 1000 }], inventoryFor: () => ({ stock }),
    validatePaidInventory: () => stock >= 1000,
    sessionReference: () => 'A1', sessionLabel: () => 'Mesa 1', sessionPayments: () => [], aggregateAccountPayments: (row, payment) => payment,
    openCashDrawer: async options => { assert.equal(options.localOnly, true); events.push('drawer'); return device.promise; },
    toast() {}, printThermalReceipt() {}, renderInventory() {}, renderInventoryMovements() {}, renderIncomeReport() {}, renderTips() {},
    renderAdminLive() {}, flushAppsScriptOutbox() {},
    closeSession: async () => { events.push('close'); return closing.promise; },
    persistCheckoutAtomically: async project => { project(); return true; },
    applyPaidInventoryLocally() {}, applyInvoiceToInventory: invoice => { state.invoiceHistory.push(invoice); },
    persistInvoiceHistory() {}, readAppsScriptOutbox: () => [], writeAppsScriptOutbox() {}, persistOfflineAdminSnapshot() {},
    checkoutSessionSignature: () => 'signature'
  });
  vm.runInContext(block('  const CHECKOUT_INTENTS_KEY =', '  const renderConsumptionSelection =')
    + ';globalThis.api={processPayment,requestPaymentDrawer};', context);
  return { api: context.api, context, events, state, session, form, hydration, closing, device };
}

test('1000 lineas y 20000 facturas: el pulso precede al primer acceso al historial durable y a la red', async () => {
  const app = harness();
  const paying = app.api.processPayment(app.form, { value: 'save' });
  assert.ok(app.events.indexOf('drawer') >= 0);
  assert.ok(app.events.indexOf('drawer') < app.events.indexOf('hydrate'));
  assert.equal(app.events.includes('persist'), false);
  assert.equal(app.events.includes('close'), false);
  await app.api.processPayment(app.form, { value: 'print' });
  assert.equal(app.events.filter(event => event === 'drawer').length, 1);
  app.hydration.resolve(); await new Promise(setImmediate);
  assert.equal(app.events.includes('close'), true);
  // An unresponsive controller must not hold the financial operation open.
  app.closing.resolve({ saved: { id: 'account' } }); await paying;
  assert.equal(app.state.invoiceHistory.length, 20001);
  assert.equal(app.state.paymentProcessing, false);
  assert.equal(app.events.includes('popup'), false);
  app.device.resolve(false);
});

for (const options of [{ received: 1 }, { stock: 999 }, { method: 'card' }, { method: 'transfer' }, { lock: false }]) {
  test('la prioridad conserva validacion y bloqueo: ' + JSON.stringify(options), async () => {
    const app = harness(options), paying = app.api.processPayment(app.form, { value: 'save' });
    app.hydration.resolve(); app.closing.resolve({ saved: {} }); await paying;
    assert.equal(app.events.includes('drawer'), false);
  });
}

test('un cierre rechazado conserva el intento y reintentarlo no repite la apertura', async () => {
  const app = harness(), paying = app.api.processPayment(app.form, { value: 'save' });
  app.hydration.resolve(); app.closing.resolve(null); await paying;
  await app.api.processPayment(app.form, { value: 'save' });
  assert.equal(app.events.filter(event => event === 'drawer').length, 1);
  assert.equal(app.state.invoiceHistory.length, 20000);
});

test('una forma atrasada conserva la recuperacion de la factura guardada por otra pestana', async () => {
  const app = harness({ received: 1 });
  const paying = app.api.processPayment(app.form, { value: 'save' });
  assert.equal(app.events.includes('hydrate'), true, 'El anticipo de caja no debe saltarse la recuperacion.');
  app.state.sessions = [];
  app.state.invoiceHistory.push({ sessionId: 'account', number: 'original' });
  app.hydration.resolve(); await paying;
  assert.equal(app.events.includes('drawer'), false);
  assert.equal(app.events.includes('persist'), false);
  assert.equal(app.state.invoiceHistory.length, 20001);
});

test('un intento pendiente recuperado no vuelve a abrir hardware', async () => {
  const app = harness({ intent: true });
  const paying = app.api.processPayment(app.form, { value: 'save' });
  app.hydration.resolve(); app.closing.resolve(null); await paying;
  assert.equal(app.events.includes('drawer'), false);
});

test('si falla el almacenamiento, abrir caja no crea factura ni imprime un cobro exitoso', async () => {
  const app = harness();
  app.context.flushDurableWrites = async () => false;
  const paying = app.api.processPayment(app.form, { value: 'save' });
  app.hydration.resolve(); await paying;
  assert.equal(app.events.filter(event => event === 'drawer').length, 1);
  assert.equal(app.events.includes('close'), false);
  assert.equal(app.state.invoiceHistory.length, 20000);
  assert.equal(app.state.paymentProcessing, false);
  app.closing.resolve(null);
  await app.api.processPayment(app.form, { value: 'save' });
  assert.equal(app.events.filter(event => event === 'drawer').length, 1);
  app.device.resolve(false);
});

test('las peticiones de cajon permanecen acotadas a las cuentas activas durante 1000 cobros', () => {
  const app = harness();
  for (let i = 0; i < 1000; i++) {
    const session = { id: String(i) }; app.state.sessions = [session];
    app.api.requestPaymentDrawer(session, { payments: [{ method: 'cash', amount: 1 }] });
    app.api.requestPaymentDrawer(session, { payments: [{ method: 'cash', amount: 1 }] });
  }
  vm.runInContext('globalThis.guards=checkoutDrawerRequests.size;', app.context);
  assert.equal(app.events.filter(event => event === 'drawer').length, 1000);
  assert.equal(app.context.guards, 1);
  app.device.resolve(true);
});

test('actualizar una factura no vuelve a convertir las 20000 ventas anteriores al reporte', () => {
  const invoice = { id: 'new', sessionId: 'new' }, counts = [];
  const state = { invoiceHistory: Array.from({ length: 20000 }, (_, i) => ({ id: i })), incomeReport: { records: [], totalRecords: 0, pendingCount: 0 } };
  const context = vm.createContext({ state, incomeFiltersFromForm: () => ({}),
    localIncomeRecords: (filters, invoices = state.invoiceHistory) => { counts.push(invoices.length); return invoices.map(row => ({ saleId: row.id, date: '2026-12-09' })); },
    incomeTotalsFromRecords: records => ({ total: records.length }) });
  if (!source.includes('  const reflectInvoiceInIncomeReport =')) {
    // BCA invalidates the report directly and never projects the whole history here.
    assert.match(block('  const applyInvoiceToInventory =', '  const paidInventoryPlan ='), /state\.incomeReport = null/);
    return;
  }
  vm.runInContext(block('  const reflectInvoiceInIncomeReport =', '  const applyInvoiceToInventory =') + ';globalThis.reflect=reflectInvoiceInIncomeReport;', context);
  context.reflect(invoice);
  assert.deepEqual(counts, [1]);
  assert.equal(state.incomeReport.records[0].saleId, 'new');
  assert.equal(state.incomeReport.pendingCount, 1);
  state.incomeReport = null;
  state.activeAdminSection = 'service';
  context.reflect(invoice);
  assert.deepEqual(counts, [1], 'Un reporte oculto sin cargar no se reconstruye durante el cobro.');
  assert.equal(state.incomeReport, null);
});
