const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const root = path.resolve(__dirname, '..');
const quote = value => "'" + value.replace(/'/g, "''") + "'";
const windows = process.platform === 'win32';

test('el ciclo RAW envia exactamente un pulso y cancela los trabajos fallidos sin hardware', { skip: !windows }, () => {
  const source = path.join(root, 'cash-drawer-printer.cs');
  const harness = path.join(__dirname, 'cash-drawer-printer-harness.cs');
  const command = `$ErrorActionPreference='Stop'; Add-Type -TypeDefinition ([IO.File]::ReadAllText(${quote(source)}) + [Environment]::NewLine + [IO.File]::ReadAllText(${quote(harness)})) -ReferencedAssemblies System.Drawing.dll; [CashDrawerPrinterTests]::Run()`;
  const output = execFileSync('powershell.exe', ['-NoProfile', '-Command', command], { encoding: 'utf8', windowsHide: true });
  assert.match(output, /RAW: ambos pines, validacion, seis fallos, cancelacion y cierre OK/);
});

test('status evita enumerar y conserva restricciones de origen, metodos y pulso unico', { skip: !windows, timeout: 20000 }, async t => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'napoles-drawer-native-'));
  let server;
  t.after(async () => {
    if (server && server.exitCode === null) { server.kill(); await new Promise(resolve => server.once('exit', resolve)); }
    fs.rmSync(fixture, { recursive: true, force: true });
  });
  fs.copyFileSync(path.join(root, 'offline-server.ps1'), path.join(fixture, 'offline-server.ps1'));
  fs.copyFileSync(path.join(root, 'cash-drawer-dispatcher.cs'), path.join(fixture, 'cash-drawer-dispatcher.cs'));
  // Toda llamada de impresora se sustituye en esta instalacion temporal; nunca usa hardware.
  fs.writeFileSync(path.join(fixture, 'cash-drawer-printer.cs'), `
public static class CashDrawerPrinter {
  public static string[] InstalledPrinters() {
    System.IO.File.AppendAllText(System.IO.Path.Combine(System.Environment.GetEnvironmentVariable("LOCALAPPDATA"), "enumerated.txt"), "list\\n");
    return new string[] { "POS-MOCK" };
  }
  public static void Open(string name, int pin) {
    System.IO.File.AppendAllText(System.IO.Path.Combine(System.Environment.GetEnvironmentVariable("LOCALAPPDATA"), "pulses.txt"), name + ":" + pin + "\\n");
  }
  public static void Open(string name, int pin, double expiresAt) {
    if (System.IO.File.Exists(System.IO.Path.Combine(System.Environment.GetEnvironmentVariable("LOCALAPPDATA"), "native-timeout.txt")))
      throw new System.TimeoutException("RAW preparation expired");
    Open(name, pin);
  }
}`);
  const port = await new Promise(resolve => {
    const probe = http.createServer().listen(0, '127.0.0.1', () => {
      const value = probe.address().port;
      probe.close(() => resolve(value));
    });
  });
  server = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(fixture, 'offline-server.ps1'), '-Port', String(port)], {
    cwd: fixture, windowsHide: true, stdio: 'ignore', env: { ...process.env, LOCALAPPDATA: fixture }
  });
  const origin = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let attempt = 0; attempt < 80; attempt++) {
    try { ready = (await fetch(origin + '/__tienda_napoles_drawer_health')).ok; } catch (_) {}
    if (ready) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal(ready, true);
  assert.equal(await (await fetch(origin + '/__tienda_napoles_drawer_health')).text(), 'OK_DRAWER_PRIORITY_V4');
  const app = { 'X-Tienda-Napoles-Drawer': '1', Origin: origin };
  const url = origin + '/__tienda_napoles_drawer';
  for (const allowedOrigin of [origin, 'https://devnnex.github.io']) {
    const response = await fetch(url + '?status=1', { headers: { ...app, Origin: allowedOrigin } });
    assert.equal(response.status, 200);
    const status = await response.json();
    assert.ok(status.deviceId);
    assert.ok(status.secret);
    assert.equal(Object.hasOwn(status, 'printers'), false);
  }
  assert.equal(fs.existsSync(path.join(fixture, 'enumerated.txt')), false);
  assert.equal((await fetch(url + '?status=1', { headers: { ...app, Origin: 'https://otro.example' } })).status, 403);
  assert.equal((await fetch(url + '?status=1', { headers: { Origin: origin } })).status, 403);
  assert.equal((await fetch(url + '?status=1', { method: 'PUT', headers: app })).status, 405);
  const list = await fetch(url, { headers: app });
  assert.equal(list.status, 200);
  assert.deepEqual((await list.json()).printers, ['POS-MOCK']);
  assert.equal(fs.readFileSync(path.join(fixture, 'enumerated.txt'), 'utf8'), 'list\n');
  const pulse = await fetch(url, {
    method: 'POST', headers: { ...app, 'Content-Type': 'application/json' }, body: JSON.stringify({ printer: 'POS-MOCK', pin: 0 })
  });
  assert.equal(pulse.status, 200);
  assert.equal((await pulse.json()).accepted, true);
  assert.equal(fs.readFileSync(path.join(fixture, 'pulses.txt'), 'utf8'), 'POS-MOCK:0\n');
  const send = expiresAt => fetch(url, {
    method: 'POST', headers: { ...app, 'Content-Type': 'application/json' },
    body: JSON.stringify({ printer: 'POS-MOCK', pin: 0, expiresAt })
  });
  assert.equal((await send(Date.now() - 1000)).status, 408);
  for (const invalid of [null, false, '2099-01-01', String(Date.now() + 60000), [], {}]) {
    assert.equal((await send(invalid)).status, 400, `plazo invalido: ${JSON.stringify(invalid)}`);
  }
  assert.equal(fs.readFileSync(path.join(fixture, 'pulses.txt'), 'utf8'), 'POS-MOCK:0\n', 'ninguna solicitud vencida o invalida debe enviar un pulso');
  assert.equal((await send(Date.now() + 60000)).status, 200);
  assert.equal(fs.readFileSync(path.join(fixture, 'pulses.txt'), 'utf8'), 'POS-MOCK:0\nPOS-MOCK:0\n');
  fs.writeFileSync(path.join(fixture, 'native-timeout.txt'), '1');
  assert.equal((await send(Date.now() + 60000)).status, 408, 'un vencimiento durante la preparacion nativa se devuelve como timeout');
  assert.equal(fs.readFileSync(path.join(fixture, 'pulses.txt'), 'utf8'), 'POS-MOCK:0\nPOS-MOCK:0\n');
  const status = await (await fetch(url + '?status=1', { headers: app })).json();
  assert.deepEqual(status.settings, { printer: 'POS-MOCK', pin: 0 });
  assert.equal(fs.readFileSync(path.join(fixture, 'enumerated.txt'), 'utf8'), 'list\n');
});
