const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

test('el cajon recibe pulsos mientras la enumeracion esta bloqueada; rafagas y plazos no repiten ordenes',
  { skip: process.platform !== 'win32', timeout: 30000 }, async t => {
    const root = path.resolve(__dirname, '..');
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'napoles-priority-'));
    let child, output = '';
    t.after(async () => {
      if (child && child.exitCode === null) { child.kill(); await new Promise(resolve => child.once('exit', resolve)); }
      fs.rmSync(fixture, { force: true, recursive: true });
    });
    for (const file of ['offline-server.ps1', 'cash-drawer-dispatcher.cs']) fs.copyFileSync(path.join(root, file), path.join(fixture, file));
    fs.writeFileSync(path.join(fixture, 'cash-drawer-printer.cs'), `
public static class CashDrawerPrinter {
  private static string File(string name) { return System.IO.Path.Combine(System.Environment.GetEnvironmentVariable("LOCALAPPDATA"), name); }
  public static string[] InstalledPrinters() {
    System.IO.File.WriteAllText(File("enumerating"), "1");
    System.Threading.Thread.Sleep(3500);
    return new string[] { "POS-MOCK" };
  }
  public static void Open(string name, int pin) { Open(name, pin, double.MaxValue); }
  public static void Open(string name, int pin, double expiresAt) {
    if (System.IO.File.Exists(File("slow-pulse"))) {
      System.IO.File.Delete(File("slow-pulse"));
      System.IO.File.WriteAllText(File("pulse-started"), "1");
      System.Threading.Thread.Sleep(1000);
    }
    if (expiresAt <= System.DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()) throw new System.TimeoutException();
    System.IO.File.AppendAllText(File("pulses"), pin + "\\n");
  }
}`);
    const port = await new Promise(resolve => {
      const probe = http.createServer().listen(0, '127.0.0.1', () => {
        const port = probe.address().port; probe.close(() => resolve(port));
      });
    });
    const origin = 'http://127.0.0.1:' + port;
    child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(fixture, 'offline-server.ps1'), '-Port', String(port)],
      { windowsHide: true, env: { ...process.env, LOCALAPPDATA: fixture }, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', data => { output += data; }); child.stderr.on('data', data => { output += data; });
    let ready = false;
    for (let i = 0; i < 80; i++) {
      try { ready = (await (await fetch(origin + '/__tienda_napoles_drawer_health')).text()) === 'OK_DRAWER_PRIORITY_V4'; } catch {}
      if (ready || child.exitCode !== null) break;
      await delay(100);
    }
    assert.equal(ready, true, output);
    const url = origin + '/__tienda_napoles_drawer';
    const headers = { Origin: origin, 'X-Tienda-Napoles-Drawer': '1', 'Content-Type': 'application/json' };
    const pulse = (pin = 0, expiresAt = Date.now() + 2500) => fetch(url, { method: 'POST', headers,
      body: JSON.stringify({ printer: 'POS-MOCK', pin, expiresAt }), signal: AbortSignal.timeout(5000) });
    assert.equal((await pulse()).status, 200);
    const controller = path.join(fixture, 'TiendaNapolesOffline/drawer-controller.json');
    const original = fs.readFileSync(controller, 'utf8'), savedAt = fs.statSync(controller).mtimeMs;
    let enumerationDone = false;
    const enumeration = fetch(url, { headers }).then(async response => { await response.json(); enumerationDone = true; });
    for (let i = 0; i < 100 && !fs.existsSync(path.join(fixture, 'enumerating')); i++) await delay(10);
    assert.equal(fs.existsSync(path.join(fixture, 'enumerating')), true);
    const started = performance.now();
    const preflight = await fetch(url, { method: 'OPTIONS', headers: { Origin: 'https://devnnex.github.io' } });
    assert.equal(preflight.status, 204);
    assert.equal((await pulse()).status, 200);
    const elapsedMs = performance.now() - started;
    assert.equal(enumerationDone, false, 'La orden debe llegar mientras la consulta normal sigue bloqueada.');
    const status = await (await fetch(url + '?status=1', { headers })).json();
    assert.equal(status.settings.printer, 'POS-MOCK');
    assert.equal(Object.hasOwn(status, 'printers'), false);
    for (let i = 0; i < 30; i++) assert.equal((await pulse()).status, 200);
    assert.equal(fs.readFileSync(controller, 'utf8'), original);
    assert.equal(fs.statSync(controller).mtimeMs, savedAt, 'La configuracion no se reescribe en cada cobro.');
    await enumeration;
    fs.writeFileSync(path.join(fixture, 'slow-pulse'), '1');
    const slow = pulse(1, Date.now() + 60000);
    for (let i = 0; i < 100 && !fs.existsSync(path.join(fixture, 'pulse-started')); i++) await delay(10);
    const burst = await Promise.all(Array.from({ length: 40 }, () => pulse(0, Date.now() + 50)));
    assert.equal((await slow).status, 200);
    assert.ok(burst.every(response => [408, 503].includes(response.status)));
    assert.ok(burst.some(response => response.status === 503), 'La admision de la cola esta acotada.');
    const pulses = fs.readFileSync(path.join(fixture, 'pulses'), 'utf8').trim().split('\n');
    assert.equal(pulses.length, 33, '32 aperturas normales y una lenta; ninguna orden vencida se ejecuta despues.');
    assert.equal(pulses.at(-1), '1');
    const finalState = JSON.parse(fs.readFileSync(controller, 'utf8'));
    assert.equal(finalState.settings.pin, 1);
    assert.equal(finalState.deviceId, JSON.parse(original).deviceId);
    t.diagnostic(JSON.stringify({ pulseWhileEnumerationBlockedMs: elapsedMs, pulses: pulses.length,
      expired: burst.filter(response => response.status === 408).length, rejectedAtCapacity: burst.filter(response => response.status === 503).length }));
  });
