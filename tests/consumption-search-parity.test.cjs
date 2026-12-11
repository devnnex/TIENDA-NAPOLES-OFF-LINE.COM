const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../app.js'), 'utf8');
const block = (a, b) => source.slice(source.indexOf('  const ' + a + ' ='), source.indexOf('  const ' + b + ' =', source.indexOf('  const ' + a + ' =') + 1));
test('el indice conserva orden, siglas, acentos y cambios locales de catalogo sin guardar resultados obsoletos', () => {
  const state = { items: ['Água fría', 'Agua con gas', 'Cerveza nacional', 'Ñandú', '123 Botella', '<img onerror=bad>', 'agua fria', 'Café'].map((name, i) => ({ id: 'p' + i, name, price: 100, sort_order: i % 3 })), inventoryMeta: {} };
  state.inventoryMeta.p1 = { code: '007', stock: 0 };
  const context = vm.createContext({ state, Intl, WeakMap, Number, String, normalizeText: text => String(text).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim() });
  vm.runInContext(block('productAcronym', 'loadInventoryStore') + block('inventoryFor', 'inventoryStatus')
    + block('productSearchScore', 'paymentMethodLabel') + ';globalThis.api={matchingProducts,matchingConsumptionProducts};', context);
  const check = () => {
    for (const query of ['', 'a', 'agua', 'AGUA FRÍA', 'af', 'acg', 'cn', '007', 'nandu', 'cafe', '123', 'no existe', '<img>', '   ', 'z'])
      assert.deepEqual(Array.from(context.api.matchingConsumptionProducts(query), row => row.id), Array.from(context.api.matchingProducts(query).slice(0, 30), row => row.id), query);
  };
  check(); state.items[0].name = 'Otra bebida'; check();
  state.inventoryMeta.p1.code = 'ZZ'; check();
  state.items[2].is_available = false; state.items[4].sort_order = -1; check();
  state.items = [...state.items.slice(3), { id: 'new', name: 'Agua nueva', sort_order: -5 }]; check();
  state.items[0] = { ...state.items[0], name: 'Reemplazo' }; check();
  state.items = []; check();
});
