<#
  OpenSTF - publish the wall over HTTPS with Tailscale Serve.
  Run by setup.ps1, and by Start Menu > OpenSTF > Enable HTTPS (Tailscale).

  The wall's video player only works on HTTPS pages (or on localhost), so
  phones and other computers open it at https://<this-pc>.<tailnet>.ts.net/.
  Uses the Tailscale already installed and logged in on this PC.

  Writes wall-url.txt (the address to open) and tailscale-status.txt:
    ok | not-installed | logged-out | https-disabled | failed
  plus a detail line. Exit code is always 0 unless -Interactive and it failed.
#>
param(
  [Parameter(Mandatory)][string]$InstallDir,
  [string]$Lang = "en",
  [switch]$Interactive   # Start Menu: show a message box with the result
)

$ErrorActionPreference = "Continue"
function T($en, $es) { if ($Lang -eq "es") { $es } else { $en } }

$urlFile = Join-Path $InstallDir "wall-url.txt"
$statusFile = Join-Path $InstallDir "tailscale-status.txt"
$localUrl = "http://localhost:8088/"

function Result($status, $url, $detail) {
  Set-Content -Path $statusFile -Value "$status`r`n$detail" -Encoding UTF8
  Set-Content -Path $urlFile -Value $url -Encoding ASCII
  # The OpenSTF shortcuts open this address
  Set-Content -Path (Join-Path $InstallDir "OpenSTF.url") -Value "[InternetShortcut]`r`nURL=$url" -Encoding ASCII
  if ($status -eq "ok") {
    Write-Host (T "Wall (HTTPS, any device on your tailnet): $url" "Muro (HTTPS, cualquier dispositivo de su tailnet): $url") -ForegroundColor Green
  } else {
    Write-Host $detail -ForegroundColor Yellow
  }
  if ($Interactive) {
    Add-Type -AssemblyName System.Windows.Forms
    $text = if ($status -eq "ok") {
      (T "HTTPS is on. Open the wall from any device on your tailnet:" "HTTPS activado. Abra el muro desde cualquier dispositivo de su tailnet:") + "`n`n$url"
    } else { $detail }
    $icon = if ($status -eq "ok") { "Information" } else { "Warning" }
    [void][System.Windows.Forms.MessageBox]::Show($text, "OpenSTF", "OK", $icon)
    if ($status -eq "ok") { Start-Process $url }
  }
}

# --- Find tailscale.exe ----------------------------------------------------
$ts = Join-Path $env:ProgramFiles "Tailscale\tailscale.exe"
if (-not (Test-Path $ts)) {
  $cmd = Get-Command tailscale -ErrorAction SilentlyContinue
  $ts = if ($cmd) { $cmd.Source } else { $null }
}
if (-not $ts) {
  Result "not-installed" $localUrl (T "Tailscale is not installed on this PC. The wall works here at $localUrl. To open it from phones and other computers, install Tailscale (https://tailscale.com/download), log in, then run Start Menu > OpenSTF > Enable HTTPS (Tailscale)." `
                                      "Tailscale no está instalado en este equipo. El muro funciona aquí en $localUrl. Para abrirlo desde teléfonos y otros equipos, instale Tailscale (https://tailscale.com/download), inicie sesión y luego ejecute Menú Inicio > OpenSTF > Activar HTTPS (Tailscale).")
  exit 0
}

# --- Logged in, and HTTPS certificates enabled for the tailnet --------------
$status = $null
try { $status = (& $ts status --json 2>$null) -join "`n" | ConvertFrom-Json } catch { }
if (-not $status -or $status.BackendState -ne "Running") {
  Result "logged-out" $localUrl (T "Tailscale is installed but not connected. Open Tailscale, log in, then run Start Menu > OpenSTF > Enable HTTPS (Tailscale). Meanwhile the wall works on this PC at $localUrl." `
                                   "Tailscale está instalado pero no conectado. Abra Tailscale, inicie sesión y luego ejecute Menú Inicio > OpenSTF > Activar HTTPS (Tailscale). Mientras tanto el muro funciona en este equipo en $localUrl.")
  exit 0
}
$domain = if ($status.CertDomains) { "$($status.CertDomains[0])" } else { "" }
if (-not $domain) {
  Result "https-disabled" $localUrl (T "HTTPS certificates are off in your tailnet. In the Tailscale admin console, open DNS (https://login.tailscale.com/admin/dns), enable MagicDNS and HTTPS Certificates, then run Start Menu > OpenSTF > Enable HTTPS (Tailscale)." `
                                       "Los certificados HTTPS están desactivados en su tailnet. En la consola de Tailscale abra DNS (https://login.tailscale.com/admin/dns), active MagicDNS y HTTPS Certificates, y luego ejecute Menú Inicio > OpenSTF > Activar HTTPS (Tailscale).")
  exit 0
}

# --- tailscale serve --------------------------------------------------------
# Run as a job with a timeout: if Tailscale needs a confirmation it would
# otherwise wait for input forever.
$job = Start-Job -ScriptBlock { param($exe) & $exe serve --bg --https=443 http://127.0.0.1:8088 2>&1 } -ArgumentList $ts
if (-not (Wait-Job $job -Timeout 60)) {
  Stop-Job $job
  $out = "timed out"
} else {
  $out = (Receive-Job $job) -join "`n"
}
Remove-Job $job -Force
$cfg = (& $ts serve status 2>&1) -join "`n"
if ($cfg -notmatch [regex]::Escape("127.0.0.1:8088")) {
  Result "failed" $localUrl ((T "Could not turn on Tailscale Serve:" "No se pudo activar Tailscale Serve:") + "`n$out`n`n" +
                             (T "If it says access denied, run Start Menu > OpenSTF > Enable HTTPS (Tailscale) as administrator." `
                                "Si indica acceso denegado, ejecute Menú Inicio > OpenSTF > Activar HTTPS (Tailscale) como administrador."))
  exit $(if ($Interactive) { 1 } else { 0 })
}
Result "ok" "https://$domain/" "https://$domain/"
exit 0
