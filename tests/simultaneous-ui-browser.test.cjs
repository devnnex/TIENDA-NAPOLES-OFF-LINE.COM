const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { chromium } = require('playwright-core');
const root = path.resolve(__dirname, '..');

// A peer checkout lets local integration runs use BCA + Offline. CI also checks
// each app in two distinct origins, as hosted BCA and loopback Offline operate.
test('dos interfaces en origenes distintos conservan su estado y responden con la red pendiente', async () => {
  const roots = [root, process.env.PEER_PROJECT_ROOT ? path.resolve(process.env.PEER_PROJECT_ROOT) : root];
  const servers = [], errors = [], measurements = [];
  let browser;
  try {
    for (const directory of roots) {
      const server = http.createServer((request, response) => {
        const name = new URL(request.url, 'http://local').pathname.slice(1);
        if (name === 'admin.html') {
          response.setHeader('Content-Type', 'text/html; charset=utf-8');
          response.end(fs.readFileSync(path.join(directory, name), 'utf8').replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, ''));
        } else if (['style.css', 'menu-cards.css'].includes(name)) {
          response.setHeader('Content-Type', 'text/css');
          response.end(fs.readFileSync(path.join(directory, name)));
        } else { response.writeHead(404); response.end(); }
      });
      servers.push(server);
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    }
    browser = await chromium.launch({executablePath: process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', headless: true});
    const context = await browser.newContext({viewport: {width: 1440, height: 1000}});
    const pages = await Promise.all(roots.map(async (directory, index) => {
      const page = await context.newPage();
      page.on('pageerror', error => errors.push(error.message));
      await page.goto(`http://127.0.0.1:${servers[index].address().port}/admin.html`);
      await page.addScriptTag({path: path.join(directory, 'sales-shift.js')});
      const lucide = [path.join(directory, 'vendor/lucide.min.js'), path.join(roots[1], 'vendor/lucide.min.js')].find(fs.existsSync);
      if (lucide) await page.addScriptTag({path: lucide});
      const source = fs.readFileSync(path.join(directory, 'app.js'), 'utf8');
      await page.addScriptTag({content: source.replace('  return { init };', '  return { init, state, bindAdmin, showAdminSection, renderInventory };')
        .replace('document.addEventListener("DOMContentLoaded", App.init);', 'window.coexistApi = App;')});
      await page.evaluate(index => {
        // No production services: remote reads remain pending throughout.
        window.fetch = async () => new Promise(() => {});
        window.remoteRead = fetch('/pending-remote-read');
        localStorage.setItem('coexistence-marker', String(index));
        sessionStorage.setItem('coexistence-session', String(index));
        document.body.classList.add('admin-authenticated');
        document.body.dataset.userRole = 'boss';
        const state = coexistApi.state;
        Object.assign(state, {page:'admin', currentUser:{id:'boss-' + index,role:'boss'}, authToken:'isolated-' + index,
          business:{business_name:'Prueba ' + index}, categories:[{id:'c1',name:'Bebidas',is_active:true}],
          items:Array.from({length:1500}, (_, i) => ({id:'p'+i,name:'Producto '+i,category_id:'c1',menu_categories:{name:'Bebidas'},price:100,is_active:true,is_available:true})),
          inventoryMeta:Object.fromEntries(Array.from({length:1500}, (_, i) => ['p'+i,{stock:100,costPrice:40,unit:'unidad'}])),
          inventoryMovements:Array.from({length:800}, (_, i) => ({movementId:'m'+i,productId:'p'+i,product:'Producto '+i,type:'SALIDA_VENTA',delta:-1,before:101,after:100,date:new Date().toISOString()}))});
        coexistApi.bindAdmin();coexistApi.showAdminSection('inventory');
      }, index);
      await page.waitForFunction(() => document.querySelectorAll('#inventoryList .inventory-row').length === 1500);
      return page;
    }));
    for (let cycle = 0; cycle < 12; cycle++) {
      for (const section of ['movements','dashboard','inventory']) {
        const results = await Promise.all(pages.map(page => page.evaluate(section => {
          const started = performance.now();
          document.querySelector(`.admin-sidebar nav a[href="#${section}"]`).click();
          return {section:coexistApi.state.activeAdminSection,ms:performance.now()-started};
        }, section)));
        for (const result of results) { assert.equal(result.section,section);measurements.push(result.ms); }
        await Promise.all(pages.map(page => page.evaluate(() => new Promise(requestAnimationFrame))));
      }
    }
    const results = await Promise.all(pages.map(page => page.evaluate(async () => {
      const list = document.querySelector('#inventoryList');
      const first = list.firstElementChild;
      for(let i=0;i<30;i++)coexistApi.renderInventory();
      const field = document.querySelector('#businessForm [name="business_name"]');
      field.value='Edicion local';field.dispatchEvent(new Event('input',{bubbles:true}));
      await new Promise(requestAnimationFrame);
      return {marker:localStorage.getItem('coexistence-marker'),session:sessionStorage.getItem('coexistence-session'),
        user:coexistApi.state.currentUser.id,sameFirst:first===list.firstElementChild,rows:list.children.length,field:field.value};
    })));
    results.forEach((result,index) => {
      assert.equal(result.marker,String(index));assert.equal(result.session,String(index));
      assert.equal(result.user,'boss-'+index);assert.equal(result.sameFirst,true);
      assert.equal(result.rows,1500);assert.equal(result.field,'Edicion local');
    });
    assert.deepEqual(errors,[]);
    const maximum = Math.max(...measurements);
    console.log('Simultaneous UI:',JSON.stringify({projects:roots.map(directory=>path.basename(directory)),windows:2,cycles:12,clicks:measurements.length,maxHandlerMs:Math.round(maximum)}));
    assert.ok(maximum<250,`An action blocked the UI for ${maximum} ms`);
    await context.close();
  } finally {
    await browser?.close();
    await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
  }
});
