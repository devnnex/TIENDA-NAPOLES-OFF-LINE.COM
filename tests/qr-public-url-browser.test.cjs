const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const test = require('node:test');
const { chromium } = require('playwright-core');
const root = path.resolve(__dirname, '..');

test('desde el administrador local, vista previa, copiar y PDF generan el QR publico sin modificar la mesa', { timeout: 30000 }, async t => {
  const server = http.createServer((request, response) => {
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    response.end(fs.readFileSync(path.join(root, 'admin.html'), 'utf8').replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, '')
      .replace(/<link\b[^>]*>/g, ''));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let browser;
  try {
    browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true });
    const context = await browser.newContext({ acceptDownloads: true }), page = await context.newPage(), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('https://**/*', route => route.abort());
    await page.goto('http://127.0.0.1:' + server.address().port + '/admin.html?forceLogin=1#tables');
    await page.addScriptTag({ path: path.join(root, 'vendor/qrcode.min.js') });
    await page.addScriptTag({ path: path.join(root, 'vendor/jspdf.umd.min.js') });
    const source = fs.readFileSync(path.join(root, 'app.js'), 'utf8')
      .replace('  return { init };', '  return { init, state, renderTableFormQr, copyQr, downloadQrPdf };')
      .replace('document.addEventListener("DOMContentLoaded", App.init);', 'window.qrTestApi = App;');
    await page.addScriptTag({ content: source });
    const expected = 'https://devnnex.github.io/TIENDA-NAPOLES-BCA.COM/index.html?mesa=mesa-7-established&page=client';
    await page.evaluate(() => {
      window.qrPayloads = []; window.copiedUrls = [];
      const NativeQr = window.QRCode;
      window.QRCode = function(host, options) { qrPayloads.push(options.text); return new NativeQr(host, options); };
      window.QRCode.CorrectLevel = NativeQr.CorrectLevel;
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async url => { copiedUrls.push(url); } } });
      const table = { id: 'table-7', table_number: 7, table_name: 'Mesa 7', qr_code: 'mesa-7-established', is_active: true };
      window.originalTable = JSON.stringify(table);
      qrTestApi.state.tables = [table]; qrTestApi.state.business = { business_name: 'Napoles' };
      qrTestApi.state.sb = new Proxy({}, { get() { throw Error('El QR no debe modificar la base de datos.'); } });
      const form = document.querySelector('#tableForm'); form.table_id.value = table.id; form.table_number.value = '7';
      qrTestApi.renderTableFormQr();
    });
    await page.waitForFunction(() => document.querySelector('#qrPreview img')?.complete);
    const preview = await page.evaluate(() => ({ text: document.querySelector('#qrPreviewLink').textContent,
      payloads: [...qrPayloads], png: document.querySelector('#qrPreview img').src }));
    assert.equal(preview.text, expected);
    assert.deepEqual(preview.payloads, [expected]);
    assert.ok(preview.png.startsWith('data:image/png;base64,'));
    await page.evaluate(() => qrTestApi.copyQr(qrTestApi.state.tables[0].qr_code));
    const downloadEvent = page.waitForEvent('download');
    await page.evaluate(() => qrTestApi.downloadQrPdf(qrTestApi.state.tables));
    const download = await downloadEvent;
    assert.equal(download.suggestedFilename(), 'qr-mesa-7-9x9.pdf');
    assert.equal(await download.failure(), null);
    const pdf = fs.readFileSync(await download.path());
    assert.equal(pdf.subarray(0, 4).toString(), '%PDF');
    const final = await page.evaluate(() => ({ copied: copiedUrls, payloads: qrPayloads,
      sameTable: JSON.stringify(qrTestApi.state.tables[0]) === originalTable }));
    assert.deepEqual(final.copied, [expected]);
    assert.deepEqual(final.payloads, [expected, expected]);
    assert.equal(final.sameTable, true);
    assert.deepEqual(errors, []);
    t.diagnostic(JSON.stringify({ localOrigin: new URL(page.url()).origin, publicQr: expected, pdfBytes: pdf.length,
      actualPngRendered: true, databaseWrites: 0, tableCodePreserved: final.sameTable }));
  } finally { await browser?.close(); await new Promise(resolve => server.close(resolve)); }
});
