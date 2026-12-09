const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

test('el iniciador exige drawer V4 y verifica ruta y contenido antes de identificar un servidor anterior', { skip: process.platform !== 'win32' }, async () => {
  // Windows runners can expose TEMP as RUNNER~1 while .NET expands its path.
  const directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'napoles-drawer-health-')));
  const admin = 'fixture-admin-drawer-health';
  fs.writeFileSync(path.join(directory, 'admin.html'), admin);
  const responses = [
    { status: 200, body: 'OK_DRAWER_PRIORITY_V4' },
    { status: 200, body: 'OK_DRAWER_FAST_V3' },
    { status: 404, body: 'Not found' },
    { status: 200, body: 'OK' }
  ];
  const seen = [];
  let adminChecks = 0;
  const server = http.createServer((request, response) => {
    if (request.url === '/admin.html') {
      response.end(adminChecks++ === 0 ? admin : 'otro-servidor');
      return;
    }
    seen.push(request.url);
    const value = responses.shift();
    response.writeHead(value.status, { 'Content-Type': 'text/plain' });
    response.end(value.body);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const scriptPath = path.join(directory, 'probe.ps1');
    fs.writeFileSync(scriptPath, `param([string]$SourcePath, [int]$Port, [string]$Fixture)
$ErrorActionPreference = 'Stop'
$source = [IO.File]::ReadAllText($SourcePath).Replace('http://127.0.0.1:8766', ('http://127.0.0.1:' + $Port))
Add-Type -TypeDefinition $source -ReferencedAssemblies System.Windows.Forms,System.Management
$flags = [Reflection.BindingFlags]'Static,NonPublic'
$health = [TiendaNapolesOffline].GetMethod('ServerSupportsDrawer', $flags)
$supported = @($health.Invoke($null, @()), $health.Invoke($null, @()), $health.Invoke($null, @()), $health.Invoke($null, @()))
$script = Join-Path $Fixture 'offline-server.ps1'
$identify = [TiendaNapolesOffline].GetMethod('GetServerScriptPath', $flags)
$recognized = @(
  $identify.Invoke($null, @('powershell.exe -NoProfile -File "' + $script + '" -Port 8766')),
  $identify.Invoke($null, @('powershell.exe -NoProfile -File "' + $script + '" -Port 9999')),
  $identify.Invoke($null, @('powershell.exe -NoProfile -File "' + (Join-Path $Fixture 'otro.ps1') + '"')),
  $identify.Invoke($null, @('powershell.exe -NoProfile -Command "offline-server.ps1"'))
)
$serves = [TiendaNapolesOffline].GetMethod('ServesFileFrom', $flags)
$adminPath = [string](Join-Path $Fixture 'admin.html')
$sameContent = @($serves.Invoke($null, @($adminPath)), $serves.Invoke($null, @($adminPath)))
@{ supported=$supported; recognized=$recognized; sameContent=$sameContent } | ConvertTo-Json -Compress
`, 'utf8');
    const output = await new Promise((resolve, reject) => {
      const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath,
        '-SourcePath', path.resolve(__dirname, '../packaging/TiendaNapolesOffline.cs'), '-Port', String(server.address().port), '-Fixture', directory],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '', stderr = '';
      child.stdout.on('data', value => { stdout += value; });
      child.stderr.on('data', value => { stderr += value; });
      child.on('error', reject);
      child.on('exit', code => code === 0 ? resolve(stdout) : reject(new Error(stderr)));
    });
    const result = JSON.parse(output.trim());
    assert.deepEqual(result.supported, [true, false, false, false]);
    assert.deepEqual(result.recognized, [path.join(directory, 'offline-server.ps1'), null, null, null]);
    assert.deepEqual(result.sameContent, [true, false]);
    assert.deepEqual(seen, Array(4).fill('/__tienda_napoles_drawer_health'));
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
