const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../app.js'), 'utf8');
const section = (from, to) => {
  const start = source.indexOf('  const ' + from + ' =');
  const end = source.indexOf('  const ' + to + ' =', start + 1);
  assert.ok(start >= 0 && end > start, from);
  return source.slice(start, end);
};
const publicClient = 'https://devnnex.github.io/TIENDA-NAPOLES-BCA.COM/index.html';
function harness(href, override) {
  const copied = [], table = { id: 'table-1', table_number: 1, qr_code: 'mesa-1-existing' };
  const context = vm.createContext({ URL, URLSearchParams, location: new URL(href), window: { FRONTEND_URL: override },
    state: { tables: [table] }, isServicePoint: () => false, toast() {},
    navigator: { clipboard: { writeText: async url => { copied.push(url); } } } });
  vm.runInContext(section('tableCode', 'generateQrDataUrl') + section('copyQr', 'downloadFromUrl')
    + section('findTableFromUrl', 'refreshTableLock')
    + ';globalThis.api={clientUrlForCode,qrTextForTable,copyQr,findTableFromUrl};', context);
  return { api: context.api, context, table, copied };
}

for (const origin of [
  'http://127.0.0.1:8766/admin.html?forceLogin=1#tables',
  'http://localhost:8766/admin.html', 'http://192.168.1.10:8766/admin.html',
  'http://[::1]:8766/admin.html', 'file:///C:/Napoles/admin.html',
  'https://devnnex.github.io/TIENDA-NAPOLES-BCA.COM/admin.html?token=private#tables'
]) test('QR publico aunque el administrador se abra desde ' + origin, () => {
  const app = harness(origin);
  const result = new URL(app.api.qrTextForTable(app.table));
  assert.equal(result.origin + result.pathname, publicClient);
  assert.equal(result.searchParams.get('mesa'), 'mesa-1-existing');
  assert.equal(result.searchParams.get('page'), 'client');
  assert.deepEqual([...result.searchParams.keys()], ['mesa', 'page']);
  assert.equal(result.hash, '');
  assert.equal(app.table.qr_code, 'mesa-1-existing', 'No regenera ni cambia el codigo de la mesa.');
});

for (const override of ['http://127.0.0.1:8766/', 'http://localhost:8766/admin.html', 'https://otro.example/', 'invalid']) {
  test('una base residual no cambia el destino publicado: ' + override, () => {
    const app = harness('http://127.0.0.1:8766/admin.html', override);
    assert.equal(new URL(app.api.clientUrlForCode('mesa-1')).origin + new URL(app.api.clientUrlForCode('mesa-1')).pathname, publicClient);
  });
}

test('copiar, QR y lectura del cliente conservan exactamente el mismo codigo', async () => {
  const app = harness('http://127.0.0.1:8766/admin.html?forceLogin=1');
  const code = 'mesa-1-a+b &/?#espacio';
  app.table.qr_code = code;
  const before = JSON.stringify(app.table);
  const url = app.api.qrTextForTable(app.table);
  await app.api.copyQr(code);
  assert.deepEqual(app.copied, [url]);
  app.context.location = new URL(url);
  assert.equal(app.api.findTableFromUrl().id, app.table.id);
  assert.equal(JSON.stringify(app.table), before);
  assert.equal(app.context.state.qrLocked, true);
});

test('las mesas sin codigo personalizado conservan el identificador mesa-numero', () => {
  const app = harness('http://127.0.0.1:8766/admin.html');
  assert.equal(new URL(app.api.qrTextForTable({ table_number: 12 })).searchParams.get('mesa'), 'mesa-12');
});
