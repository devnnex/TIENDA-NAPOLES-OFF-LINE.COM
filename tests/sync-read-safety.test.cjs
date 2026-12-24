const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const source = fs.readFileSync(path.join(__dirname, '../app.js'), 'utf8');
const offline = source.includes('  const offlineLoginRequest =');
const clone = value => JSON.parse(JSON.stringify(value));
const snapshot = () => ({ business: { id: 'business', business_name: 'Bar' }, tables: [{ id: 'table', table_number: 1 }], categories: [], items: [{ id: 'item', name: 'Agua', price: 5000 }] });
const gate = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };

function harness() {
  const initial = snapshot(), state = { ...clone(initial), page: 'admin', authToken: 'staff-a', syncFresh: {}, sessions: [], requests: [], optimisticSessionStates: new Map(), optimisticRequestStates: new Map() };
  let cached = clone(initial), cachedAdmin = null, hydrate = async () => {}, queue = { blockingRecords: [] }, rpc = async () => ({ data: clone(initial) });
  state.sb = { rpc: (...args) => rpc(...args), from() { throw Error('Unexpected direct read'); } };
  const context = vm.createContext({ state, console, Date, URLSearchParams, location: { search: '' }, navigator: { onLine: true }, window: { setTimeout }, SUPABASE_CONFIG: { url: 'test' }, DEFAULT_CURRENCY: 'COP',
    document: { documentElement: { style: { setProperty() {} } } }, localStorage: { getItem: () => JSON.stringify(cached), setItem() {} },
    readLocalJson: () => cached, bootstrapCacheKey: () => 'bootstrap', hydrateDurableKey: () => hydrate(),
    persistBootstrapCache() {}, readOfflineAdminSnapshot: () => cachedAdmin || ({ sessions: clone(state.sessions), requests: clone(state.requests) }), persistOfflineAdminSnapshot() {},
    getOfflineSyncStatus: async () => clone(queue), setScopedAdminRead: async () => true, setScopedCoreRead: async () => true,
    dbQuiet: async q => (await q)?.data, readRealtimeData: async q => (await q)?.data,
    mergeOptimisticRequests: rows => rows, mergeOptimisticSessions: rows => rows, tableCode: () => '', loadInventoryStore() {},
    applyBusinessTipSettings() {}, renderBrand() {}, renderTablePicker() {}, renderMenu() {}, renderAdminShell() {}, renderTableFormQr() {},
    syncTipFeatureVisibility() {}, renderTables() {}, renderServiceTables() {}, renderTableManager() {}, renderMenuManager() {}, renderInventory() {}, renderBusinessForm() {}, updateGlobalSyncStatus: async () => {} });
  const coreFrom = source.indexOf('  const mergePendingCoreData ='), coreTo = source.indexOf('  const updateNavRequestBadge =', coreFrom);
  const adminFrom = source.indexOf('  const pendingAdminRequestsStorageKey ='), adminTo = source.indexOf(offline ? '  const setScopedCoreRead =' : '  const mergePendingCoreData =', adminFrom);
  let definitions = source.slice(coreFrom, coreTo) + source.slice(adminFrom, adminTo);
  if (offline) definitions += source.slice(source.indexOf('  const pendingAdminReadScope ='), source.indexOf('  const setScopedAdminRead ='));
  definitions += 'let bootstrapPromise = null;' + source.slice(source.indexOf('  const loadBootstrap ='), source.indexOf('  const loadClientSnapshot ='));
  vm.runInContext(definitions + ';globalThis.api = { refreshCoreNow, loadBootstrap, loadAdminData };', context);
  return { state, api: context.api, setHydrate: value => { hydrate = value; }, setRpc: value => { rpc = value; }, setCache: value => { cached = value; }, setAdminCache: value => { cachedAdmin = value; }, setQueue: value => { queue = value; } };
}

test('bootstrap respects a price edited while its remote snapshot is in flight', async () => {
  const h = harness(), pending = gate(), remote = snapshot();
  h.setRpc(() => pending.promise);
  await h.api.loadBootstrap(); // Cached shell opens immediately; remote read stays pending.
  h.state.items[0].price = 9000;
  h.state.tables.push({ id: 'new-table', table_number: 2 });
  pending.resolve({ data: remote });
  await h.api.loadBootstrap();
  assert.equal(h.state.items[0].price, 9000, 'An older bootstrap must not undo a local price edit.');
  assert.ok(h.state.tables.some(row => row.id === 'new-table'), 'A table added during the read survives.');
});

test('bootstrap never replaces a newer synchronized catalog with an older cache', async () => {
  const h = harness();
  const current = snapshot(); current.items[0].price = 11000;
  h.setRpc(async () => ({ data: current })); await h.api.refreshCoreNow();
  h.setRpc(async () => ({ error: { message: 'Offline' } }));
  await h.api.loadBootstrap();
  assert.equal(h.state.items[0].price, 11000);
});

test('partial bootstrap data cannot empty existing tables or products', async () => {
  const h = harness(); h.setCache(null); h.setRpc(async () => ({ data: { business: snapshot().business } }));
  await h.api.loadBootstrap();
  assert.equal(h.state.tables.length, 1); assert.equal(h.state.items.length, 1);
});

test('a core read from a previous login cannot alter the current account', async () => {
  const h = harness(), pending = gate(); h.setRpc(() => pending.promise);
  const reading = h.api.refreshCoreNow(); await new Promise(resolve => setImmediate(resolve));
  h.state.authToken = 'staff-b';
  pending.resolve({ data: { ...snapshot(), tables: [], items: [] } });
  assert.equal(await reading, false); assert.equal(h.state.tables.length, 1); assert.equal(h.state.items.length, 1);
});

test('an operational read from a previous login cannot remove open consumption', async () => {
  const h = harness(), pending = gate(); h.state.sessions = [{ id: 'account', session_items: [{ id: 'line', quantity: 3, unit_price: 5000 }] }];
  h.setRpc(() => pending.promise); const reading = h.api.loadAdminData(); await new Promise(resolve => setImmediate(resolve));
  h.state.authToken = 'staff-b'; pending.resolve({ data: { sessions: [], requests: [] } });
  assert.equal(await reading, false); assert.equal(h.state.sessions[0].session_items[0].quantity, 3);
});

if (offline) {
  test('a cache finishing hydration cannot undo edits made while the interface is already available', async () => {
    const h = harness(), disk = gate(), network = gate(); h.setHydrate(() => disk.promise); h.setRpc(() => network.promise);
    const starting = h.api.loadBootstrap();
    h.state.items[0].price = 9000; h.state.tables.push({ id: 'new-table', table_number: 2 });
    h.setQueue({ blockingRecords: [{ entity: 'menu_items', recordIds: ['item'], method: 'PATCH', changedFields: ['price'] }, { entity: 'restaurant_tables', recordIds: ['new-table'], method: 'POST' }] });
    disk.resolve(); await starting;
    assert.equal(h.state.items[0].price, 9000); assert.equal(h.state.tables.length, 2);
    network.resolve({ data: snapshot() }); await h.api.loadBootstrap();
    assert.equal(h.state.items[0].price, 9000); assert.equal(h.state.tables.length, 2);
  });

  test('an unavailable queue still displays durably saved consumption on startup', async () => {
    const h = harness(); h.setAdminCache({ requests: [], sessions: [{ id: 'account', session_items: [{ id: 'line', quantity: 3, unit_price: 5000 }] }] });
    h.setQueue({ pending: 1, blockingRecords: null }); h.setRpc(async () => { throw Error('Unsafe remote read'); });
    assert.equal(await h.api.loadAdminData(), true, 'Restored consumption requests a UI refresh, without accepting a remote snapshot.');
    assert.equal(h.state.sessions[0].session_items[0].quantity, 3);
  });

  test('offline quantity pending and BCA price/new consumption converge by field', async () => {
    const h = harness(); h.state.sessions = [{ id: 'account', session_items: [{ id: 'line', quantity: 3, unit_price: 5000 }] }];
    h.setQueue({ blockingRecords: [{ entity: 'session_items', method: 'PATCH', recordIds: ['line'], sessionIds: ['account'], changedFields: ['quantity'] }] });
    h.setRpc(async () => ({ data: { requests: [], sessions: [{ id: 'account', session_items: [{ id: 'line', quantity: 1, unit_price: 7000 }, { id: 'bca-line', quantity: 2, unit_price: 9000 }] }] } }));
    await h.api.loadAdminData();
    assert.equal(h.state.sessions[0].session_items[0].quantity, 3);
    assert.equal(h.state.sessions[0].session_items[0].unit_price, 7000);
    assert.equal(h.state.sessions[0].session_items[1].id, 'bca-line');
  });

  test('worker messages preserve session remaps until login and local recovery finish', () => {
    const state = { page: 'admin', adminStartupPending: true }, remaps = [];
    const context = vm.createContext({ state, applyOfflineSessionRemap: data => remaps.push(data) });
    const from = source.indexOf('  const handleOfflineSyncMessage ='), to = source.indexOf('  const initAdmin =', from);
    vm.runInContext(source.slice(from, to) + ';globalThis.receive = handleOfflineSyncMessage;', context);
    const data = { type: 'OFFLINE_SESSION_REMAPPED', oldSessionId: 'local', newSessionId: 'remote' };
    context.receive({ data }); assert.equal(remaps.length, 0);
    assert.equal(state.deferredOfflineSyncMessages.length, 1);
    state.adminStartupPending = false;
    for (const data of state.deferredOfflineSyncMessages.splice(0)) context.receive({ data });
    assert.equal(remaps.length, 1); assert.equal(remaps[0].newSessionId, 'remote');
  });

  for (const phase of ['before', 'after']) test(`unknown offline queue ${phase} reading preserves tables, prices and consumption`, async () => {
    const h = harness(); h.state.sessions = [{ id: 'account', session_items: [{ id: 'line', quantity: 3, unit_price: 5000 }] }];
    const unknown = () => h.setQueue({ pending: 1, blockingRecords: null });
    if (phase === 'before') unknown();
    h.setRpc(async name => { if (phase === 'after') unknown(); return { data: name === 'getBootstrapData' ? { ...snapshot(), tables: [], items: [] } : { sessions: [], requests: [] } }; });
    assert.equal(await h.api.refreshCoreNow(), false); assert.equal(h.state.tables.length, 1); assert.equal(h.state.items[0].price, 5000);
    h.setQueue({ blockingRecords: [] }); if (phase === 'before') unknown();
    assert.equal(await h.api.loadAdminData(), false); assert.equal(h.state.sessions[0].session_items[0].quantity, 3);
    h.setQueue({ blockingRecords: [] });
    h.setRpc(async name => ({ data: name === 'getBootstrapData' ? { ...snapshot(), tables: [], items: [] } : { sessions: [], requests: [] } }));
    await h.api.refreshCoreNow(); await h.api.loadAdminData();
    assert.equal(h.state.tables.length, 0); assert.equal(h.state.sessions.length, 0, 'Confirmed remote closures still synchronize.');
  });

  test('an unidentified pending consumption write blocks replacement of open accounts', async () => {
    const h = harness(); h.state.sessions = [{ id: 'account', session_items: [{ id: 'line', quantity: 3, unit_price: 5000 }] }];
    h.setQueue({ blockingRecords: [{ entity: 'session_items', method: 'PATCH', recordIds: [] }] });
    h.setRpc(async () => ({ data: { sessions: [], requests: [] } }));
    assert.equal(await h.api.loadAdminData(), false); assert.equal(h.state.sessions[0].session_items.length, 1);
  });
}

test('una lectura iniciada antes del abono no revierte el pago confirmado', async () => {
  const h = harness(), pending = gate();
  h.state.sessions = [{ id: 'account', session_items: [], session_payments: [] }];
  const previous = clone(h.state.sessions);
  h.setRpc(() => pending.promise);
  const reading = h.api.loadAdminData();
  await new Promise(resolve => setImmediate(resolve));
  h.state.sessions[0].session_payments.push({ id: 'p', amount: 2000 });
  h.state.paymentRevision = 1;
  pending.resolve({ data: { sessions: previous, requests: [] } });
  await reading;
  assert.equal(h.state.sessions[0].session_payments[0].amount, 2000);
});
