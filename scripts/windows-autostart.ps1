<#
  OpenSTF Windows autostart - brings the bridge stack back after a reboot.

  On logon it: starts the host ADB server on all interfaces, waits for Docker
  Desktop (launching it if needed), runs compose up, and restarts STF if it
  came up before ADB.

  Install once (adds a launcher to the user's Startup folder, no admin needed):
    powershell -ExecutionPolicy Bypass -File scripts\windows-autostart.ps1 -Install
  Remove:
    powershell -ExecutionPolicy Bypass -File scripts\windows-autostart.ps1 -Uninstall
  Run now (what happens at logon):
    powershell -ExecutionPolicy Bypass -File scripts\windows-autostart.ps1

  Log: %LOCALAPPDATA%\openstf-autostart.log
#>
param(
  [switch]$Install,
  [switch]$Uninstall
)

$root = Split-Path $PSScriptRoot -Parent
$compose = Join-Path $root "docker-compose.client.bridge.yml"
$envFile = Join-Path $root ".env"
$launcher = Join-Path ([Environment]::GetFolderPath("Startup")) "openstf-autostart.cmd"

if ($Install) {
  $content = "@echo off`r`n" +
             "start `"`" /min powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$PSCommandPath`"`r`n"
  Set-Content -Path $launcher -Value $content -Encoding ASCII
  Write-Host "Installed: $launcher"
  Write-Host "Also enable Docker Desktop > Settings > General > 'Start Docker Desktop when you sign in'"
  exit 0
}

if ($Uninstall) {
  Remove-Item $launcher -ErrorAction SilentlyContinue
  Write-Host "Removed: $launcher"
  exit 0
}

$log = Join-Path $env:LOCALAPPDATA "openstf-autostart.log"
Start-Transcript -Path $log -Append | Out-Null
Write-Host "=== OpenSTF autostart $(Get-Date -Format s) ==="

# --- 1. Host ADB on all interfaces ----------------------------------------
# Prefer the platform-tools copy downloaded by the installer, then PATH
$bundledAdb = Join-Path $root "platform-tools\adb.exe"
if (Test-Path $bundledAdb) {
  $adbPath = $bundledAdb
} else {
  $adbCmd = Get-Command adb -ErrorAction SilentlyContinue
  if (-not $adbCmd) {
    Write-Host "ERROR: adb not found in $bundledAdb or PATH"
    Stop-Transcript | Out-Null
    exit 1
  }
  $adbPath = $adbCmd.Source
}
$listen = Get-NetTCPConnection -LocalPort 5037 -State Listen -ErrorAction SilentlyContinue
if ($listen -and -not (($listen.LocalAddress -join ",") -match "0\.0\.0\.0|::")) {
  Write-Host "ADB is listening on localhost only - restarting it on all interfaces"
  & $adbPath kill-server 2>&1 | Out-Null
  Start-Sleep -Seconds 2
  $listen = $null
}
if (-not $listen) {
  Write-Host "Starting ADB server"
  Start-Process $adbPath -ArgumentList "-a","-P","5037","nodaemon","server" -WindowStyle Hidden
  Start-Sleep -Seconds 5
}
& $adbPath devices

# --- 2. Docker Desktop ----------------------------------------------------
docker info *> $null
if ($LASTEXITCODE -ne 0) {
  $dd = Join-Path $env:ProgramFiles "Docker\Docker\Docker Desktop.exe"
  if ((Test-Path $dd) -and -not (Get-Process "Docker Desktop" -ErrorAction SilentlyContinue)) {
    Write-Host "Launching Docker Desktop"
    Start-Process $dd
  }
  $deadline = (Get-Date).AddMinutes(10)
  do {
    Start-Sleep -Seconds 5
    docker info *> $null
  } while ($LASTEXITCODE -ne 0 -and (Get-Date) -lt $deadline)
  if ($LASTEXITCODE -ne 0) {
    Write-Host "ERROR: Docker did not become ready within 10 minutes"
    Stop-Transcript | Out-Null
    exit 1
  }
}
Write-Host "Docker is ready"

# --- 3. Stack -------------------------------------------------------------
Set-Location $root
if (-not (Test-Path (Join-Path $root "license\license.json"))) {
  Write-Host "No license\license.json yet - not starting the stack (services would refuse to run)"
  Stop-Transcript | Out-Null
  exit 0
}
docker compose -f $compose --env-file $envFile up -d

# --- 4. Restart STF if it came up before ADB (provider may miss devices) ---
$adbProc = Get-Process adb -ErrorAction SilentlyContinue | Sort-Object StartTime | Select-Object -First 1
$stfStarted = docker inspect -f "{{.State.StartedAt}}" stf 2>$null
if ($adbProc -and $stfStarted) {
  if ([datetime]::Parse($stfStarted) -lt $adbProc.StartTime) {
    Write-Host "STF started before ADB - restarting STF"
    docker restart stf | Out-Null
  }
}

Write-Host "Done"
Stop-Transcript | Out-Null
