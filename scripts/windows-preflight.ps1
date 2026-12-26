<#
  OpenSTF Windows preflight - checks Docker Desktop, host ADB, ports,
  Tailscale and the license for the v3 stack (docker-compose.v3.windows.yml).

  Usage (from the repo root, in PowerShell):
    powershell -ExecutionPolicy Bypass -File scripts\windows-preflight.ps1
    powershell -ExecutionPolicy Bypass -File scripts\windows-preflight.ps1 -Start
#>
param(
  [switch]$Start,
  [string]$EnvFile = ".env",
  [string]$ComposeFile = "docker-compose.v3.windows.yml"
)

$ErrorActionPreference = "Continue"
$script:fail = 0
$script:warn = 0

function Pass($msg) { Write-Host "[ OK ] $msg" -ForegroundColor Green }
function Warn($msg) { Write-Host "[WARN] $msg" -ForegroundColor Yellow; $script:warn++ }
function Fail($msg) { Write-Host "[FAIL] $msg" -ForegroundColor Red; $script:fail++ }
function Section($msg) { Write-Host ""; Write-Host "== $msg ==" -ForegroundColor Cyan }

# --- Docker ---------------------------------------------------------------
Section "Docker Desktop"
if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
  Fail "docker not found in PATH - install Docker Desktop"
} else {
  $ver = docker version --format "{{.Server.Version}} {{.Server.Os}}" 2>$null
  if ($LASTEXITCODE -ne 0) {
    Fail "Docker daemon not reachable - start Docker Desktop"
  } else {
    Pass "Docker server $ver"
    if ($ver -notmatch "linux") { Fail "Docker is in Windows-containers mode - switch to Linux containers" }
  }
  docker compose version 2>$null | Out-Null
  if ($LASTEXITCODE -eq 0) { Pass "docker compose available" } else { Fail "docker compose plugin missing" }
}

# --- ADB ------------------------------------------------------------------
Section "Host ADB"
# Prefer the platform-tools copy downloaded by the installer, then PATH
$adbExe = $null
if (Test-Path "platform-tools\adb.exe") { $adbExe = (Resolve-Path "platform-tools\adb.exe").Path }
elseif (Get-Command adb -ErrorAction SilentlyContinue) { $adbExe = (Get-Command adb).Source }
if (-not $adbExe) {
  Fail "adb not found in platform-tools\ or PATH - install platform-tools and add to PATH"
} else {
  Pass "adb at $adbExe"
  $listen = Get-NetTCPConnection -LocalPort 5037 -State Listen -ErrorAction SilentlyContinue
  if (-not $listen) {
    Warn "Nothing listening on 5037 - starting 'adb -a -P 5037 nodaemon server'"
    Start-Process $adbExe -ArgumentList "-a","-P","5037","nodaemon","server" -WindowStyle Minimized
    Start-Sleep -Seconds 3
    $listen = Get-NetTCPConnection -LocalPort 5037 -State Listen -ErrorAction SilentlyContinue
  }
  if ($listen) {
    $addrs = ($listen | Select-Object -ExpandProperty LocalAddress -Unique) -join ", "
    if ($addrs -match "0\.0\.0\.0|::") {
      Pass "ADB listening on all interfaces ($addrs)"
    } else {
      Fail "ADB only listening on $addrs - containers can't reach it. Run: adb kill-server; then restart with 'adb -a -P 5037 nodaemon server'"
    }
  } else {
    Fail "ADB server did not start on 5037"
  }
  $devs = & $adbExe devices 2>$null | Select-Object -Skip 1 | Where-Object { $_.Trim() -ne "" }
  $ok = @($devs | Where-Object { $_ -match "\sdevice$" }).Count
  $unauth = @($devs | Where-Object { $_ -match "unauthorized" }).Count
  if ($ok -gt 0) { Pass "$ok device(s) online" } else { Warn "No online devices from host adb" }
  if ($unauth -gt 0) { Warn "$unauth device(s) unauthorized - accept the prompt on the phone" }

  $fw = Get-NetFirewallApplicationFilter -ErrorAction SilentlyContinue |
        Where-Object { $_.Program -like "*adb.exe" }
  if ($fw) { Pass "Firewall rule exists for adb.exe" }
  else { Warn "No firewall rule for adb.exe - containers may be blocked (allow it on Private networks only)" }
}

# --- Ports ----------------------------------------------------------------
Section "Ports"
$ports = @(8088, 9106, 9107)

$excluded = @()
netsh interface ipv4 show excludedportrange protocol=tcp | ForEach-Object {
  if ($_ -match "^\s*(\d+)\s+(\d+)") { $excluded += ,@([int]$matches[1], [int]$matches[2]) }
}
$hit = $false
foreach ($r in $excluded) {
  foreach ($p in $ports) {
    if ($p -ge $r[0] -and $p -le $r[1]) { Fail "Port $p is in Windows reserved range $($r[0])-$($r[1])"; $hit = $true }
  }
}
if (-not $hit) { Pass "No Hyper-V/WSL reserved ranges overlap required ports" }

$busy = $false
$stackRunning = docker ps --format "{{.Names}}" 2>$null | Select-String -Pattern "^openstf-wall$" -Quiet
foreach ($p in $ports) {
  $c = Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($c) {
    $proc = (Get-Process -Id $c.OwningProcess -ErrorAction SilentlyContinue).ProcessName
    if ($proc -match "com\.docker|docker|wslrelay|vpnkit" -and $stackRunning) { continue }
    Fail "Port $p already in use by $proc (pid $($c.OwningProcess))"
    $busy = $true
  }
}
if (-not $busy) { Pass "Required ports are free" }

# --- Tailscale ------------------------------------------------------------
Section "Tailscale (HTTPS for the wall)"
$ts = Join-Path $env:ProgramFiles "Tailscale\tailscale.exe"
if (-not (Test-Path $ts)) { $ts = (Get-Command tailscale -ErrorAction SilentlyContinue).Source }
if (-not $ts) {
  Warn "Tailscale not installed - the wall only works on this PC (http://localhost:8088/)"
} else {
  $tsStatus = $null
  try { $tsStatus = (& $ts status --json 2>$null) -join "`n" | ConvertFrom-Json } catch { }
  if (-not $tsStatus -or $tsStatus.BackendState -ne "Running") {
    Fail "Tailscale is not connected - open Tailscale and log in"
  } elseif (-not $tsStatus.CertDomains) {
    Fail "HTTPS certificates are off in the tailnet - enable MagicDNS + HTTPS at https://login.tailscale.com/admin/dns"
  } else {
    Pass "Tailscale connected, HTTPS name $($tsStatus.CertDomains[0])"
    $serve = (& $ts serve status 2>&1) -join "`n"
    if ($serve -match "127\.0\.0\.1:8088") { Pass "Tailscale Serve publishes the wall: https://$($tsStatus.CertDomains[0])/" }
    else { Fail "Tailscale Serve is not set up - run Start Menu > OpenSTF > Enable HTTPS (Tailscale)" }
  }
}

# --- .env -----------------------------------------------------------------
Section ".env"
if (-not (Test-Path $EnvFile)) {
  Fail "$EnvFile not found - run the OpenSTF installer again"
} else {
  $tag = (Get-Content $EnvFile | Where-Object { $_ -match "^\s*STF_IMAGE_TAG\s*=" } | Select-Object -First 1)
  if ($tag) { Pass $tag.Trim() } else { Warn "STF_IMAGE_TAG not set - using the latest images" }
}

# --- License --------------------------------------------------------------
Section "License"
# The license is bound to the Docker engine ID inside the Docker Desktop VM
$engineId = & docker run --rm --mount "type=bind,source=/var/lib/docker/engine-id,target=/e,readonly" alpine cat /e 2>&1
if ($LASTEXITCODE -eq 0 -and $engineId) { Pass "Docker engine ID available for license binding" }
else { Fail "Docker engine ID not found at /var/lib/docker/engine-id in the Docker Desktop VM: $engineId" }
if (Test-Path "license/license.json") {
  Pass "license/license.json present"
} else {
  Fail "license/license.json missing - get this machine's code with:"
  Write-Host "       docker compose -f $ComposeFile run --rm --no-deps spotify-healer node loader.js --machine-code"
  Write-Host "       send it to your vendor and save the license file they return as license\license.json"
}

# --- Container -> host ADB ------------------------------------------------
Section "Container to host ADB (same path the healer/monitor use)"
$probe = "apk add --no-cache -q android-tools >/dev/null; " +
         "echo RESOLVES: `$(getent ahosts host.docker.internal | awk '{print `$1}' | sort -u | tr '\n' ' '); " +
         "adb -H host.docker.internal -P 5037 devices"
$variants = [ordered]@{
  "with extra_hosts host-gateway (as in compose)" = @("--add-host", "host.docker.internal:host-gateway")
  "Docker Desktop built-in name"                  = @()
}
foreach ($label in $variants.Keys) {
  $runArgs = @("run", "--rm") + $variants[$label] + @("node:18-alpine", "sh", "-c", $probe)
  $out = & docker @runArgs 2>&1
  $resolves = ($out | Where-Object { $_ -match "^RESOLVES:" }) -replace "^RESOLVES:\s*", ""
  if ($out -match "List of devices") {
    $n = @($out | Where-Object { $_ -match "\sdevice$" }).Count
    Pass "$label -> reached host ADB, $n device(s) [resolves to $resolves]"
  } else {
    Fail "$label -> could not reach host ADB [resolves to $resolves]"
    $out | Where-Object { $_ -match "adb|connect|error" -and $_ -notmatch "^RESOLVES:" } |
      ForEach-Object { Write-Host "       $_" }
  }
}

# --- Optional start + smoke test -----------------------------------------
if ($Start) {
  Section "Starting stack"
  if ($script:fail -gt 0) { Warn "Starting despite $script:fail failure(s) above" }
  docker compose -f $ComposeFile --env-file $EnvFile up -d
  Write-Host "Waiting 45s for services..."
  Start-Sleep -Seconds 45
  docker compose -f $ComposeFile ps

  Section "Smoke test"
  $urls = [ordered]@{
    "Wall"          = "http://localhost:8088/wall/"
    "Gateway"       = "http://localhost:8088/gateway/api/devices"
    "Device info"   = "http://localhost:8088/device-info/api/device-info"
    "Healer"        = "http://localhost:9106/metrics"
    "Device mon"    = "http://localhost:9107/metrics"
  }
  foreach ($name in $urls.Keys) {
    try {
      $r = Invoke-WebRequest -Uri $urls[$name] -UseBasicParsing -TimeoutSec 10
      Pass "$name -> HTTP $($r.StatusCode)"
    } catch {
      $code = $_.Exception.Response.StatusCode.value__
      if ($code) { Warn "$name -> HTTP $code" } else { Fail "$name -> $($_.Exception.Message)" }
    }
  }
  Write-Host ""
  Write-Host "Gateway log tail:" -ForegroundColor Cyan
  cmd /c "docker logs --tail 25 device-gateway 2>&1"
}

Write-Host ""
Write-Host "Done: $script:fail failure(s), $script:warn warning(s)" -ForegroundColor $(if ($script:fail) { "Red" } else { "Green" })
