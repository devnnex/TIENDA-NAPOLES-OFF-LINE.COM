const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const test = require('node:test');
const { chromium } = require('playwright-core');
const root = path.resolve(__dirname, '..');

test('seleccion de consumos con catalogo grande reutiliza busqueda y filas al agregar, editar y quitar', { timeout: 60000 }, async t => {
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html;charset=utf-8');
    res.end(fs.readFileSync(path.join(root, 'admin.html'), 'utf8').replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, '').replace(/<link\b[^>]*>/g, ''));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let browser;
  try {
    browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true });
    const page = await browser.newPage(), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('https://**/*', route => route.abort());
    await page.goto('http://127.0.0.1:' + server.address().port + '/admin.html');
    await page.addScriptTag({ path: path.join(root, 'vendor/lucide.min.js') });
    const source = fs.readFileSync(path.join(root, 'app.js'), 'utf8')
      .replace(/webAppUrl:\s*"[^"]*"/, 'webAppUrl: ""')
      .replace('  const normalizeText = (text = "") =>', '  const normalizeText = (text = "") => (window.normalizationCalls++, normalizeTextForEntry(text));\n  const normalizeTextForEntry = (text = "") =>')
      .replace('  return { init };', '  return { init, state, bindAdmin, openConsumptionDialog, cancelConsumption, editConsumptionDraftPrice, editConsumptionDraftProduct, flushDurableWrites, renderConsumptionProductOptions, renderConsumptionSelection, queueConsumptionDraft, matchingProducts, selectConsumptionProduct };')
      .replace('document.addEventListener("DOMContentLoaded", App.init);', 'window.entryApi = App;');
    await page.addScriptTag({ content: source });
    const result = await page.evaluate(async () => {
      normalizationCalls = 0;
      const state = entryApi.state, products = Array.from({ length: 5000 }, (_, i) => ({ id: 'p' + i, name: 'Producto bebida ' + String(i).padStart(5, '0'), price: i + 100, is_available: true, sort_order: i % 7 }));
      Object.assign(state, { page: 'admin', currentUser: { id: 'boss', role: 'boss' }, items: products,
        inventoryMeta: Object.fromEntries(products.map((item, i) => [item.id, { code: 'PB' + i, stock: 1000, unit: 'unidad' }])), sessions: [], activeAdminSection: 'dashboard' });
      document.body.classList.add('admin-authenticated');
      const form = document.querySelector('#consumptionForm');
      form.session_id.value = 'table'; form.quick_checkout.value = '0';
      document.querySelector('#consumptionDialog').showModal();
      const measurements = [];
      const run = query => { const start = performance.now(); entryApi.renderConsumptionProductOptions(query); measurements.push(performance.now() - start); };
      run(''); const emptyQueryNormalizations = normalizationCalls;
      run('bebida'); normalizationCalls = 0;
      for (let i = 0; i < 12; i++) run('bebida');
      const repeatedNormalizations = normalizationCalls;
      const match = state.productPickerMatches.map(row => row.id);
      const expected = entryApi.matchingProducts('bebida').slice(0, 30).map(row => row.id);
      const original = products[0]; original.name = 'Água especial'; state.inventoryMeta.p0.code = 'ZZ00';
      run('zz00'); const freshCode = state.productPickerMatches[0]?.id;
      state.inventoryMeta.p0.stock = 0; run('zz00'); const exhausted = document.querySelector('[data-consumption-product="p0"]').disabled;
      state.inventoryMeta.p0.stock = 1000;
      state.consumptionDrafts = Array.from({ length: 300 }, (_, i) => ({ menuItemId: 'p1', itemName: 'Bebida ' + i, quantity: 1, unitPrice: 100, originalUnitPrice: 100, notes: '', payerName: '' }));
      entryApi.renderConsumptionSelection();
      const lines = document.querySelector('#consumptionSelectionLines'), first = lines.firstElementChild;
      const focused = first.querySelector('button'); focused.focus();
      const observer = new MutationObserver(() => {}); observer.observe(lines, { childList: true });
      state.consumptionDrafts.push({ menuItemId: 'p1', itemName: 'Nueva', quantity: 2, unitPrice: 100, originalUnitPrice: 100, notes: '', payerName: '' });
      const start = performance.now(); entryApi.renderConsumptionSelection(); const appendMs = performance.now() - start;
      const removedOnAppend = observer.takeRecords().reduce((sum, record) => sum + record.removedNodes.length, 0);
      const sameFirstRow = lines.firstElementChild === first, focusKept = document.activeElement === focused;
      state.consumptionDrafts[10].quantity = 3; entryApi.renderConsumptionSelection();
      const edited = lines.children[10].textContent;
      state.consumptionDrafts.splice(4, 1); entryApi.renderConsumptionSelection();
      const indices = [...lines.querySelectorAll('[data-remove-consumption-draft]')].map(node => Number(node.dataset.removeConsumptionDraft));
      return { emptyQueryNormalizations, repeatedNormalizations, maxSearchMs: Math.max(...measurements), appendMs, match, expected, freshCode, exhausted,
        sameFirstRow, focusKept, removedOnAppend, edited, indices, rows: lines.children.length, total: document.querySelector('#consumptionSelectionTotal').textContent };
    });
    t.diagnostic(JSON.stringify({ ...result, indices: result.indices.length, match: result.match.length, expected: result.expected.length }));
    assert.deepEqual(result.match, result.expected);
    assert.equal(result.freshCode, 'p0'); assert.equal(result.exhausted, true);
    assert.ok(result.emptyQueryNormalizations < 50, 'Abrir la lista vacia no prepara una busqueda que aun no se solicito.');
    assert.ok(result.repeatedNormalizations < 500, 'La misma busqueda no normaliza otra vez todo el catalogo: ' + result.repeatedNormalizations);
    assert.equal(result.sameFirstRow, true, 'Agregar una linea conserva las filas previas.');
    assert.equal(result.focusKept, true); assert.equal(result.removedOnAppend, 0);
    assert.match(result.edited, /3/); assert.equal(result.rows, 300);
    assert.deepEqual(result.indices, Array.from({ length: 300 }, (_, i) => i));
    const entries = await page.evaluate(async () => {
      const results = [];
      for (const quickCheckout of [false, true]) {
        const id = quickCheckout ? 'walk-in-load' : 'table-load';
        const session = { id, sale_channel: quickCheckout ? 'walk_in' : 'table', local_only: quickCheckout, status: 'open', table_id: quickCheckout ? null : 'table', session_items: [] };
        entryApi.state.sessions = [session];
        if (document.querySelector('#consumptionDialog').open) document.querySelector('#consumptionDialog').close();
        entryApi.openConsumptionDialog(id, { quickCheckout });
        const form = document.querySelector('#consumptionForm'), timings = [];
        for (let i = 0; i < 50; i++) {
          const start = performance.now();
          entryApi.selectConsumptionProduct('p1'); form.quantity.value = '1';
          if (!entryApi.queueConsumptionDraft()) throw Error('No agrego el producto ' + i);
          timings.push(performance.now() - start);
        }
        const first = document.querySelector('#consumptionSelectionLines').firstElementChild;
        entryApi.editConsumptionDraftProduct(49); form.quantity.value = '2'; entryApi.queueConsumptionDraft();
        const total = entryApi.state.consumptionDrafts.reduce((sum, row) => sum + row.quantity * row.unitPrice, 0);
        const rowPreserved = document.querySelector('#consumptionSelectionLines').firstElementChild === first;
        if (quickCheckout) {
          await entryApi.flushDurableWrites();
          const stored = JSON.parse(localStorage.getItem('tienda_napoles_walk_in_drafts_v1'));
          if (stored.find(row => row.id === id)?.consumption_draft.drafts.length !== 50) throw Error('Borrador no persistido');
          entryApi.cancelConsumption(); entryApi.openConsumptionDialog(id, { quickCheckout });
          if (entryApi.state.consumptionDrafts.length !== 50) throw Error('Borrador no restaurado');
        }
        results.push({ quickCheckout, maxEntryMs: Math.max(...timings), count: entryApi.state.consumptionDrafts.length, total, rowPreserved });
      }
      return results;
    });
    for (const entry of entries) {
      assert.equal(entry.count, 50); assert.equal(entry.total, 51 * 101); assert.equal(entry.rowPreserved, true);
    }
    t.diagnostic(JSON.stringify({ consecutiveEntries: entries }));
    for (const action of ['Escape', 'Enter', 'blur', 'change']) {
      const price = await page.evaluate(() => entryApi.state.consumptionDrafts[0].unitPrice);
      await page.evaluate(() => entryApi.editConsumptionDraftPrice(document.querySelector('#consumptionSelectionLines .consumption-draft-price')));
      const editor = page.locator('.consumption-draft-price-editor');
      await editor.focus();
      if (action === 'Escape') await editor.fill('9999');
      if (action === 'change') await editor.fill(String(price + 1));
      if (action === 'blur') await page.locator('#consumptionProductSearch').focus();
      else await editor.press(action === 'change' ? 'Enter' : action);
      assert.equal(await editor.count(), 0, action + ': cerrar la edicion restaura el importe guardado.');
      assert.equal(await page.evaluate(() => entryApi.state.consumptionDrafts[0].unitPrice), action === 'change' ? price + 1 : price);
    }
    assert.deepEqual(errors, []);
  } finally { await browser?.close(); await new Promise(resolve => server.close(resolve)); }
});
