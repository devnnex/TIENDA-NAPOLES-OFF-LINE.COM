const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { chromium } = require('playwright-core');
const root = path.resolve(__dirname, '..');
let browser, server;

test.before(async () => {
  server = http.createServer((request, response) => {
    const file = new URL(request.url, 'http://local').pathname.slice(1);
    if (file === 'admin.html') {
      response.setHeader('Content-Type', 'text/html; charset=utf-8');
      response.end(fs.readFileSync(path.join(root, file), 'utf8')
        .replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, '')
        .replace('</head>', '<link rel="stylesheet" href="/style.css"></head>'));
    } else if (file === 'style.css' || file === 'menu-cards.css') {
      response.setHeader('Content-Type', 'text/css');
      response.end(fs.readFileSync(path.join(root, file)));
    } else { response.writeHead(404); response.end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', headless: true });
});
test.after(async () => {
  await browser?.close();
  if (server) await new Promise(resolve => server.close(resolve));
});

async function withInventory(count, run) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    await page.goto(`http://127.0.0.1:${server.address().port}/admin.html`);
    await page.addScriptTag({ path: path.join(root, 'sales-shift.js') });
    await page.addScriptTag({ path: path.join(root, 'vendor/lucide.min.js') });
    const source = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
    await page.addScriptTag({ content: source
      .replace('  return { init };', '  return { init, state, showAdminSection, renderInventory };')
      .replace('document.addEventListener("DOMContentLoaded", App.init);', 'window.inventoryApi = App;') });
    await page.evaluate(count => {
      window.fetch = async () => new Promise(() => {});
      document.body.classList.add('admin-authenticated');
      document.body.dataset.userRole = 'boss';
      Object.assign(inventoryApi.state, {
        page: 'admin', currentUser: { id: 'boss', role: 'boss' }, business: { business_name: 'Prueba' },
        categories: [{ id: 'c1', name: 'Bebidas', is_active: true }, { id: 'c2', name: 'Comidas', is_active: true }],
        items: Array.from({ length: count }, (_, i) => ({ id: 'p' + i, name: 'Producto ' + String(i).padStart(4, '0'),
          category_id: i % 2 ? 'c2' : 'c1', menu_categories: { name: i % 2 ? 'Comidas' : 'Bebidas' },
          barcode: String(10000 + i), price: 100, is_active: true, is_available: true })),
        inventoryMeta: Object.fromEntries(Array.from({ length: count }, (_, i) => ['p' + i, { code: 'P' + i, stock: 1000, minStock: 5, costPrice: 40, unit: 'unidad' }]))
      });
      inventoryApi.showAdminSection('inventory');
    }, count);
    await run(page);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}

test('identical inventory refreshes preserve 1500 rows and the focused action while updating form preview', async () => {
  await withInventory(1500, async page => {
    await page.waitForFunction(() => document.querySelectorAll('#inventoryList .inventory-row').length === 1500);
    const result = await page.evaluate(async () => {
      const list = document.querySelector('#inventoryList');
      const first = list.firstElementChild, action = first.querySelector('[data-inventory-adjust]');
      action.focus();
      const changes = [];
      const observer = new MutationObserver(records => changes.push(...records));
      observer.observe(list, { childList: true });
      const form = document.querySelector('#inventoryForm');
      form.cost_price.value = '40'; form.sale_price.value = '100'; form.stock.value = '3';
      const durations = [];
      for (let cycle = 0; cycle < 50; cycle++) {
        const started = performance.now();
        inventoryApi.renderInventory();
        durations.push(performance.now() - started);
      }
      await new Promise(resolve => setTimeout(resolve, 0));
      observer.disconnect();
      return { cycles: durations.length, firstMs: durations[0], maxMs: Math.max(...durations),
        totalMs: durations.reduce((sum, value) => sum + value, 0),
        sameFirst: list.firstElementChild === first, focused: document.activeElement === action,
        count: list.children.length, removed: changes.reduce((sum, record) => sum + record.removedNodes.length, 0),
        preview: [...document.querySelectorAll('#inventoryLiveCalculation strong')].map(node => node.textContent.replace(/\s/g, '')) };
    });
    console.log('Inventory identical refresh:', JSON.stringify(result));
    assert.equal(result.sameFirst, true, 'An unchanged refresh must keep existing product nodes');
    assert.equal(result.focused, true, 'An unchanged refresh must keep keyboard focus');
    assert.equal(result.count, 1500);
    assert.equal(result.removed, 0);
    assert.deepEqual(result.preview, ['$60', '60%', '$120', '$300']);
  });
});

test('in-place product, category and inventory edits and every filter invalidate the inventory display', async () => {
  await withInventory(10, async page => {
    await page.waitForFunction(() => document.querySelectorAll('#inventoryList .inventory-row').length === 10);
    const mutations = [
      ['name', 'inventoryApi.state.items[0].name = "Agua especial"', 'Agua especial'],
      ['price', 'inventoryApi.state.items[0].price = 250', '$250'],
      ['category label', 'inventoryApi.state.items[0].menu_categories.name = "Especiales"', 'Especiales'],
      ['stock', 'inventoryApi.state.inventoryMeta.p0.stock = 7', '7'],
      ['cost', 'inventoryApi.state.inventoryMeta.p0.costPrice = 80', '$80'],
      ['unit', 'inventoryApi.state.inventoryMeta.p0.unit = "botella"', 'botella'],
      ['code', 'inventoryApi.state.inventoryMeta.p0.code = "AE"', 'AE'],
      ['minimum', 'inventoryApi.state.inventoryMeta.p0.minStock = 8', 'Stock bajo'],
      ['barcode', 'inventoryApi.state.items[0].barcode = "987654"', null],
      ['availability', 'inventoryApi.state.items[0].is_available = false', null],
      ['category assignment', 'inventoryApi.state.items[0].category_id = "c2"', null],
      ['category name', 'inventoryApi.state.categories[1].name = "Alimentos"', null]
    ];
    for (const [name, change, expected] of mutations) {
      const result = await page.evaluate(({ change }) => {
        const list = document.querySelector('#inventoryList'), first = list.firstElementChild;
        (0, eval)(change);
        inventoryApi.renderInventory();
        return { changed: first !== list.firstElementChild, text: list.textContent.replace(/\s/g, ''),
          categoryText: document.querySelector('#inventoryCategoryFilter').textContent };
      }, { change });
      assert.equal(result.changed, true, name + ' edits must repaint');
      if (expected) assert.ok(result.text.includes(expected.replace(/\s/g, '')), name);
      if (name === 'category name') assert.match(result.categoryText, /Alimentos/);
    }
    const filters = await page.evaluate(() => {
      const s = inventoryApi.state, list = document.querySelector('#inventoryList');
      s.inventorySearch = 'Agua'; inventoryApi.renderInventory(); const search = list.querySelectorAll('.inventory-row').length;
      s.inventorySearch = ''; s.inventoryStatusFilter = 'low'; inventoryApi.renderInventory(); const status = list.querySelectorAll('.inventory-row').length;
      s.inventoryStatusFilter = 'all'; s.inventoryCategoryFilter = 'c1'; inventoryApi.renderInventory(); const category = list.querySelectorAll('.inventory-row').length;
      s.categories.splice(0, 1); inventoryApi.renderInventory(); const normalized = s.inventoryCategoryFilter;
      const first = list.firstElementChild; inventoryApi.renderInventory();
      return { search, status, category, normalized, preservedAfterNormalization: first === list.firstElementChild };
    });
    assert.deepEqual(filters, { search: 1, status: 1, category: 4, normalized: 'all', preservedAfterNormalization: true });
    await page.evaluate(() => { inventoryApi.state.items.length = 0; inventoryApi.renderInventory(); });
    assert.equal(await page.locator('#inventoryList .inventory-row').count(), 0);
    assert.match(await page.locator('#inventoryList').textContent(), /Sin coincidencias/);
  });
});

test('partial inventory paint retains its first rows across refresh and resumes after navigating back', async () => {
  await withInventory(1500, async page => {
    const first = await page.evaluate(() => {
      const list = document.querySelector('#inventoryList');
      window.firstInventoryRow = list.firstElementChild;
      inventoryApi.renderInventory();
      const preserved = list.firstElementChild === window.firstInventoryRow;
      const count = list.children.length;
      inventoryApi.showAdminSection('dashboard');
      return { preserved, count };
    });
    assert.ok(first.count > 0 && first.count < 1500, 'The fixture must exercise an unfinished progressive paint');
    await page.waitForTimeout(100);
    assert.equal(await page.locator('#inventoryList .inventory-row').count(), first.count, 'Hidden inventory must pause painting');
    const resumed = await page.evaluate(() => {
      inventoryApi.showAdminSection('inventory');
      return document.querySelector('#inventoryList').firstElementChild === window.firstInventoryRow;
    });
    await page.waitForFunction(() => document.querySelectorAll('#inventoryList .inventory-row').length === 1500);
    assert.equal(first.preserved, true, 'An identical render must keep the partial paint');
    assert.equal(resumed, true, 'Returning to inventory must resume existing rows');
  });
});
