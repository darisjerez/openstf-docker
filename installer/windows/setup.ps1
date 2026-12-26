<#
  OpenSTF Windows setup - run by OpenSTF-Setup.exe after files are copied
  (also safe to re-run for upgrades/repairs).

  Downloads adb, writes .env, logs in to GHCR, pulls images, reads this
  machine's license code, installs the license file if given, starts the
  stack (moving a v2/STF install over to v3) and publishes the wall over HTTPS
  with Tailscale Serve. Result for the wizard: install-status.txt (ready |
  needs-license | license-error) + install-detail.txt, and wall-url.txt.
  Exit code != 0 = failed (see logs\setup.log).
#>
param(
  [Parameter(Mandatory)][string]$InstallDir,
  [string]$ImageTag = "latest",
  [string]$GhcrUser = "",
  [string]$TokenFile = "",
  [string]$LicenseFile = "",
  [string]$Lang = "en"
)

# Not "Stop": Windows PowerShell 5.1 turns any stderr output from docker
# (compose writes progress there) into terminating errors. Native exit codes
# are checked explicitly; cmdlets that must succeed use -ErrorAction Stop.
$ErrorActionPreference = "Continue"
$ProgressPreference = "SilentlyContinue"   # Invoke-WebRequest is very slow with a progress bar
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$compose = Join-Path $InstallDir "docker-compose.v3.windows.yml"
$envFile = Join-Path $InstallDir ".env"
$licenseDir = Join-Path $InstallDir "license"
$licensePath = Join-Path $licenseDir "license.json"
$statusFile = Join-Path $InstallDir "install-status.txt"
$detailFile = Join-Path $InstallDir "install-detail.txt"
$logDir = Join-Path $InstallDir "logs"

New-Item -ItemType Directory -Force -Path $logDir, $licenseDir | Out-Null
Start-Transcript -Path (Join-Path $logDir "setup.log") -Append | Out-Null
Remove-Item $statusFile, $detailFile -ErrorAction SilentlyContinue
$Host.UI.RawUI.WindowTitle = "OpenSTF Setup"

function T($en, $es) { if ($Lang -eq "es") { $es } else { $en } }
function Step($en, $es) { Write-Host ""; Write-Host "==> $(T $en $es)" -ForegroundColor Cyan }
function Finish($status, $detail) {
  Set-Content -Path $statusFile -Value $status -Encoding ASCII
  Set-Content -Path $detailFile -Value $detail -Encoding UTF8
}

try {
  # --- 1. Docker Desktop running, Linux containers --------------------------
  Step "Waiting for Docker Desktop..." "Esperando a Docker Desktop..."
  docker info *> $null
  if ($LASTEXITCODE -ne 0) {
    $dd = Join-Path $env:ProgramFiles "Docker\Docker\Docker Desktop.exe"
    if (Test-Path $dd) { Start-Process $dd }
    $deadline = (Get-Date).AddMinutes(10)
    do {
      Start-Sleep -Seconds 5
      docker info *> $null
    } while ($LASTEXITCODE -ne 0 -and (Get-Date) -lt $deadline)
    if ($LASTEXITCODE -ne 0) {
      throw (T "Docker Desktop did not start within 10 minutes. Open Docker Desktop, wait until it says 'Engine running', then run Setup again." `
              "Docker Desktop no arrancó en 10 minutos. Abra Docker Desktop, espere a que indique 'Engine running' y vuelva a ejecutar el instalador.")
    }
  }
  $os = (docker version --format "{{.Server.Os}}" 2>$null) -join ""
  if ($os -notmatch "linux") {
    throw (T "Docker is in Windows-containers mode. Right-click the Docker icon > 'Switch to Linux containers', then run Setup again." `
            "Docker está en modo de contenedores Windows. Clic derecho en el icono de Docker > 'Switch to Linux containers' y vuelva a ejecutar el instalador.")
  }
  Write-Host (T "Docker is ready" "Docker está listo")

  # --- 2. ADB (Android platform-tools) --------------------------------------
  $adbExe = Join-Path $InstallDir "platform-tools\adb.exe"
  if (-not (Test-Path $adbExe)) {
    Step "Downloading Android platform-tools (adb)..." "Descargando Android platform-tools (adb)..."
    $zip = Join-Path $env:TEMP "openstf-platform-tools.zip"
    Invoke-WebRequest -UseBasicParsing -Uri "https://dl.google.com/android/repository/platform-tools-latest-windows.zip" -OutFile $zip -ErrorAction Stop
    Expand-Archive -Path $zip -DestinationPath $InstallDir -Force -ErrorAction Stop
    Remove-Item $zip -ErrorAction SilentlyContinue
  }
  Write-Host "adb: $adbExe"

  # --- 3. .env --------------------------------------------------------------
  Step "Writing configuration..." "Guardando configuración..."
  $vars = [ordered]@{}
  if (Test-Path $envFile) {
    Get-Content $envFile | ForEach-Object {
      if ($_ -match "^\s*([A-Z_]+)\s*=\s*(.*)$") { $vars[$matches[1]] = $matches[2].Trim() }
    }
  }
  # PUBLIC_IP was only used by STF (v2)
  $vars.Remove("PUBLIC_IP")
  $vars["STF_IMAGE_TAG"] = $ImageTag
  ($vars.GetEnumerator() | ForEach-Object { "$($_.Key)=$($_.Value)" }) | Set-Content -Path $envFile -Encoding ASCII -ErrorAction Stop
  Write-Host "STF_IMAGE_TAG=$ImageTag"

  # --- 4. GHCR login --------------------------------------------------------
  if ($TokenFile -and (Test-Path $TokenFile)) {
    Step "Signing in to the image registry..." "Iniciando sesión en el registro de imágenes..."
    $token = (Get-Content $TokenFile -Raw).Trim()
    Remove-Item $TokenFile -ErrorAction SilentlyContinue
    $out = $token | docker login ghcr.io -u $GhcrUser --password-stdin 2>&1
    if ($LASTEXITCODE -ne 0) {
      throw (T "The access token was rejected by ghcr.io. Check it with your vendor and run Setup again.`n$out" `
              "ghcr.io rechazó el token de acceso. Verifíquelo con su proveedor y vuelva a ejecutar el instalador.`n$out")
    }
  }

  # --- 5. Images ------------------------------------------------------------
  Step "Downloading OpenSTF images (several GB the first time, please wait)..." `
       "Descargando imágenes de OpenSTF (varios GB la primera vez, por favor espere)..."
  Set-Location $InstallDir
  & docker compose -f $compose --env-file $envFile pull
  if ($LASTEXITCODE -ne 0) {
    throw (T "Could not download the images. Check the internet connection and the access token." `
            "No se pudieron descargar las imágenes. Revise la conexión a internet y el token de acceso.")
  }

  # --- 6. Machine code ------------------------------------------------------
  Step "Reading this computer's machine code..." "Leyendo el código de máquina de este equipo..."
  $out = & docker compose -f $compose --env-file $envFile run --rm --no-deps spotify-healer node loader.js --machine-code 2>&1
  $machineCode = ($out | ForEach-Object { "$_".Trim() } | Where-Object { $_ -match "^[0-9A-F]{4}(-[0-9A-F]{4}){7}$" } | Select-Object -Last 1)
  if (-not $machineCode) { throw "Could not read the machine code:`n$($out -join "`n")" }
  Set-Content -Path (Join-Path $InstallDir "machine-code.txt") -Value $machineCode -Encoding ASCII
  Write-Host "Machine code / Código de máquina: $machineCode" -ForegroundColor Yellow

  # --- 7. License -----------------------------------------------------------
  if ($LicenseFile) {
    Step "Installing license file..." "Instalando archivo de licencia..."
    try {
      $lic = Get-Content $LicenseFile -Raw -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop
      if (-not $lic.payload -or -not $lic.signature) { throw "not a license" }
    } catch {
      throw (T "The selected license file is not valid: $LicenseFile" "El archivo de licencia seleccionado no es válido: $LicenseFile")
    }
    Copy-Item -Path $LicenseFile -Destination $licensePath -Force -ErrorAction Stop
  }

  # --- 8. HTTPS via Tailscale Serve ------------------------------------------
  Step "Publishing the wall over HTTPS (Tailscale)..." "Publicando el muro por HTTPS (Tailscale)..."
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot "tailscale-serve.ps1") -InstallDir $InstallDir -Lang $Lang
  $appUrl = (Get-Content (Join-Path $InstallDir "wall-url.txt") -Raw -ErrorAction SilentlyContinue)
  $appUrl = if ($appUrl) { $appUrl.Trim() } else { "http://localhost:8088/" }

  # --- 9. Autostart at logon ------------------------------------------------
  $autostart = Join-Path $InstallDir "scripts\windows-autostart.ps1"
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $autostart -Install | Out-Null

  if (-not (Test-Path $licensePath)) {
    Set-Clipboard -Value $machineCode
    Finish "needs-license" $machineCode
    Write-Host ""
    Write-Host (T "Installed. Send the machine code above to your vendor (copied to the clipboard)." `
                  "Instalado. Envíe el código de máquina de arriba a su proveedor (copiado al portapapeles).") -ForegroundColor Green
    exit 0
  }

  # --- 10. Start the stack and confirm the license --------------------------
  Step "Starting OpenSTF..." "Iniciando OpenSTF..."
  # Upgrading from v2 (STF): the old RethinkDB must be running when the new
  # device-info starts for the first time, so it can copy labels/accounts.
  $v2 = @(docker ps -a --format "{{.Names}}" 2>$null | Where-Object { $_ -in @("stf", "stf-rethinkdb") })
  if ($v2 -contains "stf-rethinkdb") { docker start stf-rethinkdb 2>&1 | Out-Null }
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $autostart
  $deadline = (Get-Date).AddMinutes(2)
  $licenseLine = $null
  do {
    Start-Sleep -Seconds 3
    $licenseLine = docker logs spotify-healer 2>&1 | Where-Object { "$_" -match "^\[license\]" } | Select-Object -First 1
  } while (-not $licenseLine -and (Get-Date) -lt $deadline)

  if ("$licenseLine" -match "^\[license\] ok") {
    if ($v2) {
      Step "Moving device labels and accounts from v2..." "Migrando etiquetas y cuentas de dispositivos desde v2..."
      $deadline = (Get-Date).AddMinutes(1)
      do {
        Start-Sleep -Seconds 2
        $imported = docker logs device-info 2>&1 | Where-Object { "$_" -match "Imported \d+ devices|No RethinkDB data imported" } | Select-Object -First 1
      } while (-not $imported -and (Get-Date) -lt $deadline)
      Write-Host "$imported"
      if ("$imported" -match "^Imported") {
        # STF and RethinkDB are retired in v3. The RethinkDB volume is kept.
        docker rm -f $v2 2>&1 | Out-Null
        Write-Host (T "Removed the old STF containers" "Se eliminaron los contenedores antiguos de STF")
      } else {
        Write-Host (T "Old STF containers kept: device info was not imported (see 'docker logs device-info')" `
                      "Se conservaron los contenedores antiguos de STF: no se importó la información de dispositivos (vea 'docker logs device-info')") -ForegroundColor Yellow
      }
    }
    Finish "ready" "$licenseLine"
    Write-Host ""
    Write-Host (T "OpenSTF is running: $appUrl" "OpenSTF está funcionando: $appUrl") -ForegroundColor Green
    exit 0
  }
  # License rejected (wrong machine, expired, ...): stop crash-looping services
  # and set the file aside so autostart doesn't start them again at logon
  & docker compose -f $compose --env-file $envFile down 2>&1 | Out-Null
  Move-Item -Path $licensePath -Destination "$licensePath.rejected" -Force -ErrorAction SilentlyContinue
  $reason = if ($licenseLine) { "$licenseLine" -replace "^\[license\]\s*", "" } else { T "no response from services" "sin respuesta de los servicios" }
  Set-Clipboard -Value $machineCode
  Finish "license-error" "$reason`n$machineCode"
  Write-Host (T "License problem: $reason" "Problema con la licencia: $reason") -ForegroundColor Red
  exit 0
}
catch {
  Write-Host ""
  Write-Host "ERROR: $($_.Exception.Message)" -ForegroundColor Red
  Finish "failed" $_.Exception.Message
  Write-Host (T "Press Enter to close this window" "Presione Enter para cerrar esta ventana")
  [void](Read-Host)
  exit 1
}
finally {
  Stop-Transcript | Out-Null
}
