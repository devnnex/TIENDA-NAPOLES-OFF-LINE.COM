const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../app.js'), 'utf8');
const section = (start, end) => {
  const from = source.indexOf(start), to = source.indexOf(end, from);
  assert.ok(from >= 0 && to > from, start);
  return source.slice(from, to);
};
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};
const settle = () => new Promise(setImmediate);

function harness(overrides = {}) {
  const timers = new Map(), calls = [], failures = [], warnings = [];
  let nextTimer = 0;
  const state = { page: 'admin', currentUser: { id: 'cashier' }, authToken: 'token', invoiceHistory: [] };
  const context = vm.createContext({
    state, navigator: { onLine: true }, OFFLINE_SYNC_PULSE_MS: 2500,
    window: {
      clearInterval: id => timers.delete(id),
      setInterval: (callback, delay) => { assert.equal(delay, 2500); timers.set(++nextTimer, callback); return nextTimer; }
    },
    flushOfflineQueue: async () => { calls.push('offline'); },
    flushAppsScriptOutbox: async () => { calls.push('apps-script'); },
    updateGlobalSyncStatus: async () => { calls.push('status'); },
    refreshOfflineLogin: async () => { calls.push('login'); },
    console: { warn: (...args) => warnings.push(args) },
    // Observe the actual periodic promises without creating process-level unhandled rejections in the red run.
    track: promise => { promise.catch(error => failures.push(error)); },
    ...overrides
  });
  vm.runInContext(section('  const startOfflineSyncPulse =', '  const waitForPwaController =')
    .replaceAll('void pulse()', 'track(pulse())') + ';globalThis.start=startOfflineSyncPulse;', context);
  return { context, state, timers, calls, failures, warnings, tick: () => [...timers.values()][0]() };
}

test('slow periodic synchronization stays single across 12 ticks and timer restart, then runs again', async () => {
  const offline = deferred(), apps = deferred(), status = deferred();
  const calls = [];
  const h = harness({
    flushOfflineQueue: async () => { calls.push('offline'); await offline.promise; },
    flushAppsScriptOutbox: async () => { calls.push('apps-script'); await apps.promise; },
    updateGlobalSyncStatus: async () => { calls.push('status'); await status.promise; }
  });
  h.context.start();
  for (let i = 0; i < 11; i++) h.tick();
  assert.deepEqual(calls, ['offline']);
  h.context.start();
  assert.equal(h.timers.size, 1);
  assert.deepEqual(calls, ['offline']);
  offline.resolve(); await settle();
  h.tick(); assert.deepEqual(calls, ['offline', 'apps-script']);
  apps.resolve(); await settle();
  h.tick(); assert.deepEqual(calls, ['offline', 'apps-script', 'status']);
  status.resolve(); await settle();
  h.tick(); await settle();
  assert.deepEqual(calls, ['offline', 'apps-script', 'status', 'offline', 'apps-script', 'status']);
  assert.deepEqual(h.failures, []);
});

test('login renewal is single and pending or disconnected authentication does not send queues', async () => {
  const login = deferred(); let renewals = 0;
  const h = harness({ refreshOfflineLogin: async () => { renewals++; await login.promise; } });
  h.state.offlineLoginPending = true;
  h.context.start();
  for (let i = 0; i < 11; i++) h.tick();
  h.context.start();
  assert.equal(renewals, 1);
  assert.deepEqual(h.calls, []);
  login.resolve(); await settle();
  assert.deepEqual(h.calls, []);
  h.context.navigator.onLine = false;
  h.tick(); await settle();
  assert.equal(renewals, 1);
  assert.deepEqual(h.calls, []);
  h.context.navigator.onLine = true;
  h.context.refreshOfflineLogin = async () => { renewals++; h.state.offlineLoginPending = false; };
  h.tick(); await settle();
  assert.equal(renewals, 2);
  assert.deepEqual(h.calls, ['offline', 'apps-script', 'status']);
});

for (const failedStep of ['refreshOfflineLogin', 'flushOfflineQueue', 'flushAppsScriptOutbox', 'updateGlobalSyncStatus']) {
  test(`a rejected ${failedStep} is handled and the following periodic pulse can retry`, async () => {
    const h = harness();
    if (failedStep === 'refreshOfflineLogin') h.state.offlineLoginPending = true;
    const error = new Error('temporary ' + failedStep);
    h.context[failedStep] = async () => { throw error; };
    h.context.start(); await settle();
    assert.deepEqual(h.failures, [], 'A periodic failure must not escape as an unhandled rejection.');
    assert.equal(h.warnings.length, 1);
    let retried = 0;
    h.context[failedStep] = async () => { retried++; h.state.offlineLoginPending = false; };
    h.tick(); await settle();
    assert.equal(retried, 1);
    assert.deepEqual(h.failures, []);
  });
}

test('browser reset skips automatic work and the next pulse resumes', async () => {
  const h = harness(); h.state.loginStorageResetting = true;
  h.context.start(); await settle();
  assert.deepEqual(h.calls, []);
  h.state.loginStorageResetting = false;
  h.tick(); await settle();
  assert.deepEqual(h.calls, ['offline', 'apps-script', 'status']);
});

test('explicit force and retry calls keep their own messages and responses while the periodic pulse is waiting', async () => {
  const channels = [], sent = [];
  class Channel {
    constructor() { this.port1 = { close() {} }; this.port2 = {}; channels.push(this); }
  }
  const h = harness({ MessageChannel: Channel, isAppsScriptConfigured: () => false });
  h.context.navigator.serviceWorker = { controller: { postMessage: payload => sent.push(payload) } };
  h.context.window.setTimeout = () => 1;
  h.context.window.clearTimeout = () => {};
  vm.runInContext(section('  const flushOfflineQueue =', '  const reportNetworkStatus =')
    + ';globalThis.flushOfflineQueue=flushOfflineQueue;', h.context);
  h.context.start();
  const manual = h.context.flushOfflineQueue(true, 1000, true);
  assert.equal(sent.length, 2);
  assert.equal(sent[0].force, false);
  assert.equal(sent[1].force, true);
  assert.equal(sent[1].retryFailed, true);
  assert.equal(sent[1].authToken, 'token');
  channels[1].port1.onmessage({ data: { ok: false, counts: { failed: 1 } } });
  assert.equal((await manual).counts.failed, 1);
  for (let i = 0; i < 11; i++) h.tick();
  assert.equal(sent.length, 2);
  const controller = h.context.navigator.serviceWorker.controller;
  const postMessage = controller.postMessage;
  const manualFailure = new Error('explicit transport failure');
  controller.postMessage = () => { throw manualFailure; };
  await assert.rejects(h.context.flushOfflineQueue(true, 1000, true), error => error === manualFailure);
  assert.equal(h.warnings.length, 0, 'The periodic catch must not consume explicit call failures.');
  controller.postMessage = postMessage;
  channels[0].port1.onmessage({ data: { ok: true, counts: {} } });
  await settle();
  h.tick(); assert.equal(sent.length, 3);
  channels.at(-1).port1.onmessage({ data: { ok: true, counts: {} } });
  await settle();
  assert.deepEqual(h.failures, []);
});
