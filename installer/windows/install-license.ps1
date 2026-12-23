<#
  OpenSTF - install or replace the license file (Start Menu shortcut).
  Lets the user pick the license.json from their vendor, then re-runs setup.ps1
  to install it, start the stack and confirm the license is accepted.
#>
param([string]$Lang = "en")

Add-Type -AssemblyName System.Windows.Forms
$installDir = Split-Path $PSScriptRoot -Parent
function T($en, $es) { if ($Lang -eq "es") { $es } else { $en } }
function Show($text, $icon) {
  [void][System.Windows.Forms.MessageBox]::Show($text, "OpenSTF", "OK", $icon)
}

$dialog = New-Object System.Windows.Forms.OpenFileDialog
$dialog.Title = T "Select the OpenSTF license file" "Seleccione el archivo de licencia de OpenSTF"
$dialog.Filter = (T "License file" "Archivo de licencia") + " (*.json)|*.json|" + (T "All files" "Todos los archivos") + " (*.*)|*.*"
$dialog.InitialDirectory = [Environment]::GetFolderPath("UserProfile") + "\Downloads"
if ($dialog.ShowDialog() -ne [System.Windows.Forms.DialogResult]::OK) { exit 0 }

$imageTag = "latest"
$envFile = Join-Path $installDir ".env"
if (Test-Path $envFile) {
  $line = Get-Content $envFile | Where-Object { $_ -match "^\s*STF_IMAGE_TAG\s*=" } | Select-Object -First 1
  if ($line) { $imageTag = ($line -split "=", 2)[1].Trim() }
}

& powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot "setup.ps1") `
  -InstallDir $installDir -ImageTag $imageTag -LicenseFile $dialog.FileName -Lang $Lang

$codeFile = Join-Path $installDir "machine-code.txt"
$machineCode = if (Test-Path $codeFile) { (Get-Content $codeFile -Raw).Trim() } else { "?" }

$statusFile = Join-Path $installDir "install-status.txt"
$detailFile = Join-Path $installDir "install-detail.txt"
$status = if (Test-Path $statusFile) { (Get-Content $statusFile -Raw).Trim() } else { "failed" }
$detail = if (Test-Path $detailFile) { (Get-Content $detailFile -Raw).Trim() } else { "" }

switch ($status) {
  "ready" {
    Show (T "License installed. OpenSTF is running." "Licencia instalada. OpenSTF está funcionando.") "Information"
    Start-Process (Join-Path $installDir "OpenSTF.url")
  }
  "license-error" {
    $reason = ($detail -split "`n")[0]
    Show ((T "The license was not accepted:" "La licencia no fue aceptada:") + "`n`n$reason`n`n" +
          (T "Send this machine code to your vendor (copied to the clipboard):" "Envíe este código de máquina a su proveedor (copiado al portapapeles):") +
          "`n`n$machineCode") "Warning"
  }
  default {
    Show ((T "Setup could not finish:" "La instalación no pudo completarse:") + "`n`n$detail`n`n" +
          (T "Log file:" "Registro:") + " $installDir\logs\setup.log") "Error"
  }
}
