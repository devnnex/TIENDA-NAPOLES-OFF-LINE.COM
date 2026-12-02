const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

// Trusted test process override: production has no alternate endpoint or mock switch.
module.exports = function startServer(root, port, users) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'napoles-login-server-'));
  const fixture = path.join(directory, 'users.json');
  const wrapper = path.join(directory, 'server.ps1');
  fs.writeFileSync(fixture, JSON.stringify(users));
  fs.writeFileSync(wrapper, `param([string]$Root,[int]$Port,[string]$Fixture)
$global:TrustedLoginFixture = Get-Content -LiteralPath $Fixture -Raw | ConvertFrom-Json
function Invoke-RestMethod {
  param([string]$Uri,[string]$Method,$Headers,[string]$ContentType,[string]$Body,[int]$TimeoutSec)
  if ($Uri -ne 'https://izvcbkwgtciuoampunba.supabase.co/rest/v1/rpc/login' -or $Method -ne 'Post' -or $TimeoutSec -gt 3) { throw 'invalid_test_transport' }
  $credential = $Body | ConvertFrom-Json
  foreach ($entry in $global:TrustedLoginFixture) {
    if ($entry.username -eq $credential.username -and $entry.pin -eq $credential.pin) {
      return @{ token=$entry.token; user=$entry.user }
    }
  }
  return $null
}
& (Join-Path $Root 'offline-server.ps1') -Port $Port
`);
  const process = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', wrapper, '-Root', root, '-Port', String(port), '-Fixture', fixture], { cwd: root, windowsHide: true, stdio: 'ignore' });
  return process;
};
