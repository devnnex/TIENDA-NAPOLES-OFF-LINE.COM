param(
  [int]$Port = 8766
)

$ErrorActionPreference = "Stop"
$root = [System.IO.Path]::GetFullPath($PSScriptRoot)
$rootPrefix = $root.TrimEnd([System.IO.Path]::DirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
Add-Type -Path (Join-Path $root "cash-drawer-dispatcher.cs") -ErrorAction Stop
$listener = New-Object CashDrawerDispatcher($Port)

function Get-ContentType([string]$path) {
  switch ([System.IO.Path]::GetExtension($path).ToLowerInvariant()) {
    ".html" { return "text/html; charset=utf-8" }
    ".css" { return "text/css; charset=utf-8" }
    ".js" { return "text/javascript; charset=utf-8" }
    ".cjs" { return "text/javascript; charset=utf-8" }
    ".json" { return "application/json; charset=utf-8" }
    ".webmanifest" { return "application/manifest+json; charset=utf-8" }
    ".svg" { return "image/svg+xml" }
    ".png" { return "image/png" }
    ".jpg" { return "image/jpeg" }
    ".jpeg" { return "image/jpeg" }
    ".webp" { return "image/webp" }
    ".mp3" { return "audio/mpeg" }
    default { return "application/octet-stream" }
  }
}

function Send-Text($response, [int]$statusCode, [string]$text) {
  $bytes = [System.Text.Encoding]::UTF8.GetBytes($text)
  $response.StatusCode = $statusCode
  $response.ContentType = "text/plain; charset=utf-8"
  $response.ContentLength64 = $bytes.Length
  $response.OutputStream.Write($bytes, 0, $bytes.Length)
}

function Send-Json($response, [int]$statusCode, $value) {
  $bytes = [System.Text.Encoding]::UTF8.GetBytes(($value | ConvertTo-Json -Compress -Depth 4))
  $response.StatusCode = $statusCode
  $response.ContentType = "application/json; charset=utf-8"
  $response.ContentLength64 = $bytes.Length
  $response.OutputStream.Write($bytes, 0, $bytes.Length)
}

function Confirm-OnlineLogin([string]$username, [string]$pin) {
  $username = $username.Trim().ToLowerInvariant()
  if ($username -notmatch '^[a-z0-9._-]{3,40}$' -or $pin -notmatch '^[0-9]{4,12}$') {
    throw "invalid_online_credential"
  }
  # Configuration belongs to this installation, never to the enrollment request.
  $application = [System.IO.File]::ReadAllText((Join-Path $root "app.js"))
  $urlMatch = [regex]::Match($application, 'url:\s*"(https://[a-z0-9]+\.supabase\.co)"')
  $keyMatch = [regex]::Match($application, 'anonKey:\s*"([A-Za-z0-9._-]+)"')
  if (-not $urlMatch.Success -or -not $keyMatch.Success -or
      $urlMatch.Groups[1].Value -ne "https://izvcbkwgtciuoampunba.supabase.co") {
    throw "invalid_online_configuration"
  }
  $headers = @{ apikey = $keyMatch.Groups[1].Value; Authorization = "Bearer " + $keyMatch.Groups[1].Value }
  $body = @{ username = $username; pin = $pin } | ConvertTo-Json -Compress
  $session = Invoke-RestMethod -Uri ($urlMatch.Groups[1].Value + "/rest/v1/rpc/login") -Method Post -Headers $headers -ContentType "application/json" -Body $body -TimeoutSec 3
  if (-not $session.token -or -not $session.user.id -or $session.user.is_active -eq $false -or
      ([string]$session.user.username).ToLowerInvariant() -ne $username) {
    throw "online_login_rejected"
  }
  return $session
}

$drawerBridgeLoaded = $false
$loginVaultLoaded = $false
$drawerStatePath = Join-Path $env:LOCALAPPDATA "TiendaNapolesOffline\drawer-controller.json"
function Get-DrawerState {
  if (Test-Path -LiteralPath $drawerStatePath) {
    try { return Get-Content -LiteralPath $drawerStatePath -Raw -Encoding UTF8 | ConvertFrom-Json } catch { }
  }
  $state = @{ deviceId = [guid]::NewGuid().ToString(); secret = ([guid]::NewGuid().ToString("N") + [guid]::NewGuid().ToString("N")); settings = $null }
  Save-DrawerState $state
  return $state
}
function Save-DrawerState($state) {
  $directory = Split-Path -Parent $drawerStatePath
  [System.IO.Directory]::CreateDirectory($directory) | Out-Null
  $temporary = $drawerStatePath + ".tmp"
  [System.IO.File]::WriteAllText($temporary, ($state | ConvertTo-Json -Compress -Depth 4), (New-Object System.Text.UTF8Encoding($false)))
  Move-Item -LiteralPath $temporary -Destination $drawerStatePath -Force
}


function Invoke-DrawerRequest($context) {
  $request = $context.Request
  $response = $context.Response
        $bcaOrigin = $request.Headers["Origin"] -eq "https://devnnex.github.io"
        if ($bcaOrigin -and [System.Net.IPAddress]::IsLoopback($request.RemoteEndPoint.Address)) {
          $response.Headers["Access-Control-Allow-Origin"] = "https://devnnex.github.io"
          $response.Headers["Vary"] = "Origin"
          if ($request.HttpMethod -eq "OPTIONS") {
            $response.Headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS"
            $response.Headers["Access-Control-Allow-Headers"] = "Content-Type, X-Tienda-Napoles-Drawer"
            $response.Headers["Access-Control-Allow-Private-Network"] = "true"
            $response.StatusCode = 204
            return
          }
        }
        $sameOrigin = $request.Headers["Origin"] -eq "http://127.0.0.1:$Port" -or
          ($request.HttpMethod -eq "GET" -and (
            $request.Headers["Sec-Fetch-Site"] -eq "same-origin" -or
            ($request.UrlReferrer -and $request.UrlReferrer.GetLeftPart([System.UriPartial]::Authority) -eq "http://127.0.0.1:$Port")
          ))
        $fromApp = $request.Headers["X-Tienda-Napoles-Drawer"] -eq "1"
        if ((-not $sameOrigin -and -not $bcaOrigin) -or -not $fromApp -or -not [System.Net.IPAddress]::IsLoopback($request.RemoteEndPoint.Address)) {
          Send-Json $response 403 @{ error = "Solicitud local no autorizada." }
          return
        }
        if ($request.HttpMethod -ne "GET" -and $request.HttpMethod -ne "POST") {
          Send-Json $response 405 @{ error = "Metodo no permitido." }
          return
        }
        try {
          if (-not $drawerBridgeLoaded) {
            Add-Type -Path (Join-Path $root "cash-drawer-printer.cs") -ReferencedAssemblies "System.Drawing.dll" -ErrorAction Stop
            $drawerBridgeLoaded = $true
          }
          if ($request.HttpMethod -eq "GET") {
            $drawerState = Get-DrawerState
            $status = @{ settings = $drawerState.settings; deviceId = $drawerState.deviceId; secret = $drawerState.secret }
            # El sondeo de estado no necesita consultar todas las colas de Windows.
            # La lista sigue disponible al abrir la configuracion (GET sin status).
            if ($request.QueryString["status"] -ne "1") {
              $status.printers = @([CashDrawerPrinter]::InstalledPrinters())
            }
            Send-Json $response 200 $status
          } else {
            if ($request.ContentLength64 -lt 1 -or $request.ContentLength64 -gt 1024) {
              Send-Json $response 400 @{ error = "Configuracion de impresora no valida." }
              return
            }
            $reader = New-Object System.IO.StreamReader($request.InputStream, [System.Text.Encoding]::UTF8)
            $settings = $reader.ReadToEnd() | ConvertFrom-Json -ErrorAction Stop
            $name = [string]$settings.printer
            $pin = [int]$settings.pin
            if ([string]::IsNullOrWhiteSpace($name) -or $null -eq $settings.pin -or ($pin -ne 0 -and $pin -ne 1)) {
              Send-Json $response 400 @{ error = "Selecciona una impresora y el pin del cajon." }
              return
            }
            # No ejecutar un pulso que haya vencido mientras esperaba en la cola HTTP.
            # Los clientes anteriores pueden omitir el plazo.
            if ($null -ne $settings.PSObject.Properties["expiresAt"]) {
              $expiry = $settings.expiresAt
              if (($expiry -isnot [int] -and $expiry -isnot [long] -and $expiry -isnot [double] -and $expiry -isnot [decimal]) -or
                  [double]::IsNaN([double]$expiry) -or [double]::IsInfinity([double]$expiry)) {
                Send-Json $response 400 @{ error = "Plazo de apertura no valido." }
                return
              }
              if ([double]$expiry -le [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()) {
                Send-Json $response 408 @{ error = "La orden de apertura vencio. Solicita la apertura de nuevo." }
                return
              }
            }
            if ($null -ne $settings.PSObject.Properties["expiresAt"]) {
              [CashDrawerPrinter]::Open($name, $pin, [double]$expiry)
            } else {
              [CashDrawerPrinter]::Open($name, $pin)
            }
            $drawerState = Get-DrawerState
            if ($drawerState.settings.printer -ne $name -or [int]$drawerState.settings.pin -ne $pin) {
              $drawerState.settings = @{ printer = $name; pin = $pin }
              Save-DrawerState $drawerState
            }
            Send-Json $response 200 @{ accepted = $true; printer = $name }
          }
        } catch [System.TimeoutException] {
          Send-Json $response 408 @{ error = "La orden de apertura vencio antes de enviar el pulso." }
        } catch {
          Send-Json $response 503 @{ error = "No se pudo enviar la orden al cajon. Verifica la impresora POS, su conexion y el pin seleccionado." }
        }
        return
}

# The runspace shares compiled printer types but owns its request handling.
# It performs no login, printer enumeration, static file or financial work.
$drawerWorker = $null
$drawerWorkerRunspace = $null
$drawerWorkerResult = $null
# Compilar al arrancar evita que el primer pulso espere al compilador C#.
# Si falla, el endpoint conserva su manejo de errores y puede volver a cargarlo.
try {
  Add-Type -Path (Join-Path $root "cash-drawer-printer.cs") -ReferencedAssemblies "System.Drawing.dll" -ErrorAction Stop
  $drawerBridgeLoaded = $true
} catch { }

try {
  # Create controller identity once before either worker can read it.
  $null = Get-DrawerState
  $drawerWorkerRunspace = [runspacefactory]::CreateRunspace()
  $drawerWorkerRunspace.Open()
  $drawerWorker = [powershell]::Create()
  $drawerWorker.Runspace = $drawerWorkerRunspace
  $workerScript = @'
param($dispatcher, $applicationRoot, $serverPort, $statePath, $bridgeLoaded, $definitions)
$ErrorActionPreference = "Stop"
$root = $applicationRoot
$Port = $serverPort
$drawerStatePath = $statePath
$drawerBridgeLoaded = $bridgeLoaded
. ([scriptblock]::Create($definitions))
$dispatcher.PriorityReady = $true
while ($true) {
  $context = $dispatcher.GetPriorityContext()
  if ($null -eq $context) { break }
  try {
    $context.Response.Headers["Cache-Control"] = "no-cache"
    $context.Response.KeepAlive = $false
    Invoke-DrawerRequest $context
  } catch {
    try { Send-Json $context.Response 503 @{ error = "No se pudo procesar la orden de caja." } } catch { }
  } finally {
    try { $context.Response.Close() } catch { }
  }
}
'@
  $definitions = @("Send-Json", "Get-DrawerState", "Save-DrawerState", "Invoke-DrawerRequest") | ForEach-Object {
    "function " + $_ + " {" + (Get-Item ("Function:\" + $_)).Definition + "}"
  }
  $null = $drawerWorker.AddScript($workerScript).AddArgument($listener).AddArgument($root).AddArgument($Port).AddArgument($drawerStatePath).AddArgument($drawerBridgeLoaded).AddArgument(($definitions -join [Environment]::NewLine))
  $drawerWorkerResult = $drawerWorker.BeginInvoke()
  $listener.Start()
} catch {
  exit 2
}

try {
  while ($listener.IsListening) {
    $context = $null
    try {
      $context = $listener.GetContext()
      if ($null -eq $context) { break }
      $request = $context.Request
      $response = $context.Response
      $response.Headers["Cache-Control"] = "no-cache"
      $response.KeepAlive = $false

      if ($request.Url.AbsolutePath -eq "/__tienda_napoles_browser_reset_health") {
        Send-Text $response 200 "OK_BROWSER_RESET_V1"
        continue
      }

      if ($request.Url.AbsolutePath -eq "/__tienda_napoles_browser_reset") {
        if ($request.HttpMethod -ne "POST" -or
            $request.Headers["Origin"] -ne "http://127.0.0.1:$Port" -or
            $request.Headers["X-Tienda-Napoles-Reset"] -ne "1" -or
            -not [System.Net.IPAddress]::IsLoopback($request.RemoteEndPoint.Address)) {
          Send-Json $response 403 @{ error = "Solicitud local no autorizada." }
          continue
        }
        if ($request.ContentLength64 -lt 1 -or $request.ContentLength64 -gt 67108864) {
          Send-Json $response 413 @{ error = "Respaldo de navegador no valido." }
          continue
        }
        try {
          $reader = New-Object System.IO.StreamReader($request.InputStream, [System.Text.Encoding]::UTF8)
          $snapshotText = $reader.ReadToEnd()
          $snapshot = $snapshotText | ConvertFrom-Json -ErrorAction Stop
          $backupDirectory = Join-Path $env:LOCALAPPDATA "TiendaNapolesOffline\browser-reset-backups"
          $backupPath = Join-Path $backupDirectory "before-login.bin"
          $pendingPath = Join-Path $backupDirectory "recovery-pending.txt"
          Add-Type -AssemblyName System.Security
          if ($snapshot.action -eq "recover") {
            if ([System.IO.File]::Exists($pendingPath)) {
              $resetId = [System.IO.File]::ReadAllText($pendingPath)
              $recovered = [System.Security.Cryptography.ProtectedData]::Unprotect([System.IO.File]::ReadAllBytes($backupPath), $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
              $jsonText = '{"ok":true,"resetId":"' + $resetId + '","recovery":' + [System.Text.Encoding]::UTF8.GetString($recovered) + '}'
              $jsonBytes = [System.Text.Encoding]::UTF8.GetBytes($jsonText)
              $response.ContentType = "application/json; charset=utf-8"
              $response.ContentLength64 = $jsonBytes.Length
              $response.OutputStream.Write($jsonBytes, 0, $jsonBytes.Length)
            } else { Send-Json $response 200 @{ ok = $true; recovery = $null } }
            continue
          }
          if ($snapshot.action -eq "complete") {
            if ([System.IO.File]::Exists($pendingPath) -and [System.IO.File]::ReadAllText($pendingPath) -eq [string]$snapshot.resetId) {
              [System.IO.File]::Delete($pendingPath)
            }
            Send-Json $response 200 @{ ok = $true }
            continue
          }
          if ($snapshot.version -ne 1 -or $snapshot.origin -ne "http://127.0.0.1:$Port" -or $null -eq $snapshot.databases) {
            throw "invalid_storage_snapshot"
          }
          if ([System.IO.File]::Exists($pendingPath)) { throw "pending_recovery_required" }
          $plainBytes = [System.Text.Encoding]::UTF8.GetBytes($snapshotText)
          $protectedBytes = [System.Security.Cryptography.ProtectedData]::Protect($plainBytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
          $null = New-Item -ItemType Directory -Path $backupDirectory -Force
          $temporaryPath = Join-Path $backupDirectory ([Guid]::NewGuid().ToString("N") + ".tmp")
          $file = [System.IO.File]::Open($temporaryPath, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
          try { $file.Write($protectedBytes, 0, $protectedBytes.Length); $file.Flush($true) } finally { $file.Dispose() }
          if ([System.IO.File]::Exists($backupPath)) {
            [System.IO.File]::Replace($temporaryPath, $backupPath, (Join-Path $backupDirectory "previous-login.bin"), $true)
          } else { [System.IO.File]::Move($temporaryPath, $backupPath) }
          $resetId = [Guid]::NewGuid().ToString("N")
          $pendingBytes = [System.Text.Encoding]::UTF8.GetBytes($resetId)
          $pendingFile = [System.IO.File]::Open($pendingPath, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
          try { $pendingFile.Write($pendingBytes, 0, $pendingBytes.Length); $pendingFile.Flush($true) } finally { $pendingFile.Dispose() }
          # Sent only after a durable, Windows-user-encrypted backup exists.
          $response.Headers["Clear-Site-Data"] = '"cache", "cookies", "storage"'
          $response.Headers["Cache-Control"] = "no-store"
          Send-Json $response 200 @{ ok = $true; backupSaved = $true; resetId = $resetId }
        } catch {
          Send-Json $response 503 @{ error = "No se pudo respaldar el navegador. No se borro el almacenamiento." }
        }
        continue
      }

      if ($request.Url.AbsolutePath -eq "/__tienda_napoles_health") {
        Send-Text $response 200 "OK"
        continue
      }

      if ($request.Url.AbsolutePath -eq "/__tienda_napoles_drawer_health") {
        if ($listener.PriorityReady -and -not $drawerWorkerResult.IsCompleted) {
          Send-Text $response 200 "OK_DRAWER_PRIORITY_V4"
        } else { Send-Text $response 503 "DRAWER_NOT_READY" }
        continue
      }

      if ($request.Url.AbsolutePath -eq "/__tienda_napoles_login_health") {
        Send-Text $response 200 "OK_LOGIN_VERIFIED_V2"
        continue
      }

      if ($request.Url.AbsolutePath -eq "/__tienda_napoles_login") {
        if ($request.HttpMethod -ne "POST" -or
            $request.Headers["Origin"] -ne "http://127.0.0.1:$Port" -or
            $request.Headers["X-Tienda-Napoles-Login"] -ne "1" -or
            -not [System.Net.IPAddress]::IsLoopback($request.RemoteEndPoint.Address)) {
          Send-Json $response 403 @{ error = "Solicitud local no autorizada." }
          continue
        }
        if ($request.ContentLength64 -lt 1 -or $request.ContentLength64 -gt 16000) {
          Send-Json $response 400 @{ error = "Credencial local no valida." }
          continue
        }
        try {
          if (-not $loginVaultLoaded) {
            Add-Type -Path (Join-Path $root "offline-login-vault.cs") -ReferencedAssemblies "System.Security.dll" -ErrorAction Stop
            $loginVaultLoaded = $true
          }
          $reader = New-Object System.IO.StreamReader($request.InputStream, [System.Text.Encoding]::UTF8)
          $payload = $reader.ReadToEnd() | ConvertFrom-Json -ErrorAction Stop
          switch ([string]$payload.action) {
            "enroll" {
              $session = Confirm-OnlineLogin ([string]$payload.username) ([string]$payload.pin)
              $userJson = $session.user | ConvertTo-Json -Compress -Depth 8
              [OfflineLoginVault]::Enroll([string]$payload.username, [string]$payload.pin, [string]$session.token, $userJson)
              Send-Json $response 200 @{ ok = $true }
            }
            "verify" {
              $result = [OfflineLoginVault]::Verify([string]$payload.username, [string]$payload.pin)
              if ($result.Status -eq "ok") {
                Send-Json $response 200 @{ status = "ok"; token = $result.Token; user = ($result.UserJson | ConvertFrom-Json) }
              } else {
                Send-Json $response 200 @{ status = $result.Status }
              }
            }
            "forget" {
              [OfflineLoginVault]::Forget([string]$payload.username)
              Send-Json $response 200 @{ ok = $true }
            }
            default { Send-Json $response 400 @{ error = "Operacion local no valida." } }
          }
        } catch {
          Send-Json $response 503 @{ error = "No se pudo validar el acceso local en este equipo." }
        }
        continue
      }

      if ($request.Url.AbsolutePath -eq "/__tienda_napoles_drawer") {
        Invoke-DrawerRequest $context
        continue
      }

      if ($request.HttpMethod -ne "GET" -and $request.HttpMethod -ne "HEAD") {
        Send-Text $response 405 "Metodo no permitido"
        continue
      }

      $relativePath = [System.Uri]::UnescapeDataString($request.Url.AbsolutePath).TrimStart("/")
      if ([string]::IsNullOrWhiteSpace($relativePath)) {
        $relativePath = "index.html"
      }
      $relativePath = $relativePath.Replace('/', [System.IO.Path]::DirectorySeparatorChar)
      $filePath = [System.IO.Path]::GetFullPath((Join-Path $root $relativePath))

      if (-not $filePath.StartsWith($rootPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
        Send-Text $response 403 "Acceso no permitido"
        continue
      }
      if ([System.IO.Directory]::Exists($filePath)) {
        $filePath = Join-Path $filePath "index.html"
      }
      if (-not [System.IO.File]::Exists($filePath)) {
        Send-Text $response 404 "Archivo no encontrado"
        continue
      }

      $bytes = [System.IO.File]::ReadAllBytes($filePath)
      $response.StatusCode = 200
      $response.ContentType = Get-ContentType $filePath
      $response.ContentLength64 = $bytes.Length
      if ($request.HttpMethod -ne "HEAD") {
        $response.OutputStream.Write($bytes, 0, $bytes.Length)
      }
    } catch {
      if ($null -ne $context) {
        try { Send-Text $context.Response 500 "Error local" } catch {}
      }
    } finally {
      if ($null -ne $context) {
        try { $context.Response.OutputStream.Close() } catch {}
        try { $context.Response.Close() } catch {}
      }
    }
  }
} finally {
  try { $listener.Stop() } catch {}
  try { $listener.Close() } catch {}
  if ($null -ne $drawerWorker) { try { $drawerWorker.Stop(); $drawerWorker.Dispose() } catch {} }
  if ($null -ne $drawerWorkerRunspace) { try { $drawerWorkerRunspace.Dispose() } catch {} }
}
