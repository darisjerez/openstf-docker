; OpenSTF Device Farm - Windows installer (Inno Setup 6)
; Built by .github/workflows/build-windows-installer.yml:
;   ISCC.exe /DAppVersion=v1.2.3 installer\windows\OpenSTF.iss
; AppVersion doubles as the Docker image tag the install pulls.

#ifndef AppVersion
  #define AppVersion "latest"
#endif
; GHCR account the per-client read-only tokens belong to
#define GhcrUser "darisjerez"

[Setup]
AppId={{8C1E8C43-5B0E-4C55-9D0B-0B6F2B7E6A11}
AppName=OpenSTF Device Farm
AppVersion={#AppVersion}
AppPublisher=OpenSTF
DefaultDirName={autopf}\OpenSTF
DefaultGroupName=OpenSTF
DisableProgramGroupPage=yes
; Per-user install: no admin prompt, and the folder stays writable for .env/license
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
OutputDir=Output
OutputBaseFilename=OpenSTF-Setup-{#AppVersion}
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
ShowLanguageDialog=yes
UninstallDisplayName=OpenSTF Device Farm
CloseApplications=no
SetupIconFile=openstf.ico
UninstallDisplayIcon={app}\openstf.ico

[Languages]
Name: "es"; MessagesFile: "compiler:Languages\Spanish.isl"
Name: "en"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"

[Files]
Source: "..\..\docker-compose.v3.windows.yml"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\..\scripts\windows-autostart.ps1"; DestDir: "{app}\scripts"; Flags: ignoreversion
Source: "..\..\scripts\windows-preflight.ps1"; DestDir: "{app}\scripts"; Flags: ignoreversion
Source: "setup.ps1"; DestDir: "{app}\scripts"; Flags: ignoreversion
Source: "install-license.ps1"; DestDir: "{app}\scripts"; Flags: ignoreversion
Source: "tailscale-serve.ps1"; DestDir: "{app}\scripts"; Flags: ignoreversion
Source: "openstf.ico"; DestDir: "{app}"; Flags: ignoreversion

[Dirs]
Name: "{app}\license"
Name: "{app}\logs"

[InstallDelete]
; v2 (STF) stack file, replaced by docker-compose.v3.windows.yml
Type: files; Name: "{app}\docker-compose.client.bridge.yml"

[INI]
; Placeholder until setup.ps1 writes the HTTPS (Tailscale) address
Filename: "{app}\OpenSTF.url"; Section: "InternetShortcut"; Key: "URL"; String: "http://localhost:8088/"

[Icons]
Name: "{group}\OpenSTF"; Filename: "{app}\OpenSTF.url"; IconFilename: "{app}\openstf.ico"
Name: "{group}\{cm:InstallLicense}"; Filename: "powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -File ""{app}\scripts\install-license.ps1"" -Lang {language}"; WorkingDir: "{app}"
Name: "{group}\{cm:EnableHttps}"; Filename: "powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File ""{app}\scripts\tailscale-serve.ps1"" -InstallDir ""{app}"" -Interactive -Lang {language}"; WorkingDir: "{app}"
Name: "{group}\{cm:Diagnostics}"; Filename: "powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -NoExit -File ""{app}\scripts\windows-preflight.ps1"""; WorkingDir: "{app}"
Name: "{group}\{cm:UninstallProgram,OpenSTF}"; Filename: "{uninstallexe}"
Name: "{userdesktop}\OpenSTF"; Filename: "{app}\OpenSTF.url"; IconFilename: "{app}\openstf.ico"; Tasks: desktopicon

[Run]
Filename: "{app}\OpenSTF.url"; Description: "{cm:OpenNow}"; Flags: postinstall shellexec nowait skipifsilent; Check: IsReady

[UninstallRun]
Filename: "powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -File ""{app}\scripts\windows-autostart.ps1"" -Uninstall"; Flags: runhidden; RunOnceId: "RemoveAutostart"
Filename: "docker.exe"; Parameters: "compose -f ""{app}\docker-compose.v3.windows.yml"" --env-file ""{app}\.env"" down"; WorkingDir: "{app}"; Flags: runhidden; RunOnceId: "StackDown"

[UninstallDelete]
; Data volumes (database, license state) and license\ are kept for reinstalls
Type: filesandordirs; Name: "{app}\platform-tools"
Type: filesandordirs; Name: "{app}\logs"
Type: files; Name: "{app}\.env"
Type: files; Name: "{app}\machine-code.txt"
Type: files; Name: "{app}\install-status.txt"
Type: files; Name: "{app}\install-detail.txt"
Type: files; Name: "{app}\wall-url.txt"
Type: files; Name: "{app}\tailscale-status.txt"

[CustomMessages]
en.DockerMissing=Docker Desktop is required but was not found on this computer.%n%nInstall Docker Desktop, open it once and wait until it is running, then run this setup again.%n%nOpen the Docker Desktop download page now?
es.DockerMissing=Se requiere Docker Desktop, pero no se encontró en este equipo.%n%nInstale Docker Desktop, ábralo una vez y espere a que esté en ejecución; luego vuelva a ejecutar este instalador.%n%n¿Abrir ahora la página de descarga de Docker Desktop?
en.TokenTitle=Image access
es.TokenTitle=Acceso a las imágenes
en.TokenDesc=Access token provided by your vendor
es.TokenDesc=Token de acceso proporcionado por su proveedor
en.TokenIntro=OpenSTF downloads its components from a private registry. Enter the access token your vendor gave you.%n%nWhen upgrading an existing installation you can leave it blank.
es.TokenIntro=OpenSTF descarga sus componentes desde un registro privado. Ingrese el token de acceso que le entregó su proveedor.%n%nSi está actualizando una instalación existente puede dejarlo en blanco.
en.TokenLabel=Access token:
es.TokenLabel=Token de acceso:
en.TokenRequired=Please enter the access token from your vendor.
es.TokenRequired=Ingrese el token de acceso de su proveedor.
en.LicTitle=License
es.LicTitle=Licencia
en.LicDesc=License file from your vendor
es.LicDesc=Archivo de licencia de su proveedor
en.LicIntro=If you already have your license file (license.json), select it here.%n%nIf not, leave it blank: setup will show this computer's machine code to send to your vendor, and you can add the license later from Start Menu > OpenSTF.
es.LicIntro=Si ya tiene su archivo de licencia (license.json), selecciónelo aquí.%n%nSi no, déjelo en blanco: el instalador mostrará el código de máquina de este equipo para enviarlo a su proveedor, y podrá agregar la licencia después desde Menú Inicio > OpenSTF.
en.LicLabel=License file (optional):
es.LicLabel=Archivo de licencia (opcional):
en.LicFilter=License file (*.json)|*.json|All files (*.*)|*.*
es.LicFilter=Archivo de licencia (*.json)|*.json|Todos los archivos (*.*)|*.*
en.Running=Setting up OpenSTF - follow the progress in the console window (downloading images can take several minutes)...
es.Running=Configurando OpenSTF - siga el progreso en la ventana de consola (la descarga de imágenes puede tardar varios minutos)...
en.FinishReady=OpenSTF is installed and running.%n%nOpen the wall from any phone or computer on your tailnet:%n%n%1%n%nThe OpenSTF shortcut on the desktop and in the Start Menu opens the same address.
es.FinishReady=OpenSTF está instalado y en funcionamiento.%n%nAbra el muro desde cualquier teléfono o equipo de su tailnet:%n%n%1%n%nEl acceso directo OpenSTF del escritorio y del Menú Inicio abre la misma dirección.
en.FinishReadyNoHttps=OpenSTF is installed and running on this PC: %1%n%nIt is not reachable from phones yet:%n%n%2
es.FinishReadyNoHttps=OpenSTF está instalado y funcionando en este equipo: %1%n%nTodavía no es accesible desde teléfonos:%n%n%2
en.FinishNeedsLicense=OpenSTF is installed but needs a license to run.%n%nSend this machine code to your vendor (already copied to the clipboard):%n%n%1%n%nWhen you receive the license file, open Start Menu > OpenSTF > Install license file.
es.FinishNeedsLicense=OpenSTF está instalado pero necesita una licencia para funcionar.%n%nEnvíe este código de máquina a su proveedor (ya está copiado al portapapeles):%n%n%1%n%nCuando reciba el archivo de licencia, abra Menú Inicio > OpenSTF > Instalar licencia.
en.FinishLicenseError=OpenSTF is installed but the license was not accepted:%n%n%1%n%nSend this machine code to your vendor for a new license (copied to the clipboard):%n%n%2%n%nThen open Start Menu > OpenSTF > Install license file.
es.FinishLicenseError=OpenSTF está instalado pero la licencia no fue aceptada:%n%n%1%n%nEnvíe este código de máquina a su proveedor para obtener una nueva licencia (copiado al portapapeles):%n%n%2%n%nLuego abra Menú Inicio > OpenSTF > Instalar licencia.
en.FinishFailed=Setup copied the files but could not finish configuring OpenSTF.%n%nDetails are in:%n%1%n%nFix the problem and run Setup again, or send that file to your vendor.
es.FinishFailed=El instalador copió los archivos pero no pudo terminar de configurar OpenSTF.%n%nLos detalles están en:%n%1%n%nCorrija el problema y vuelva a ejecutar el instalador, o envíe ese archivo a su proveedor.
en.InstallLicense=Install license file
es.InstallLicense=Instalar licencia
en.EnableHttps=Enable HTTPS (Tailscale)
es.EnableHttps=Activar HTTPS (Tailscale)
en.Diagnostics=Diagnostics
es.Diagnostics=Diagnóstico
en.OpenNow=Open OpenSTF now
es.OpenNow=Abrir OpenSTF ahora

[Code]
var
  TokenPage: TInputQueryWizardPage;
  LicensePage: TInputFileWizardPage;
  SetupStatus: String;
  MachineCode: String;
  LicenseReason: String;
  WallUrl: String;
  TailscaleStatus: String;

function DockerInstalled: Boolean;
var
  ResultCode: Integer;
begin
  Result := FileExists(ExpandConstant('{commonpf64}\Docker\Docker\Docker Desktop.exe'));
  if not Result then
    Result := Exec(ExpandConstant('{cmd}'), '/C where docker.exe', '', SW_HIDE, ewWaitUntilTerminated, ResultCode) and (ResultCode = 0);
end;

function InitializeSetup: Boolean;
var
  ErrorCode: Integer;
begin
  Result := True;
  if not DockerInstalled then
  begin
    if MsgBox(CustomMessage('DockerMissing'), mbError, MB_YESNO) = IDYES then
      ShellExec('open', 'https://www.docker.com/products/docker-desktop/', '', '', SW_SHOWNORMAL, ewNoWait, ErrorCode);
    Result := False;
  end;
end;

procedure InitializeWizard;
begin
  TokenPage := CreateInputQueryPage(wpSelectDir, CustomMessage('TokenTitle'), CustomMessage('TokenDesc'), CustomMessage('TokenIntro'));
  TokenPage.Add(CustomMessage('TokenLabel'), True);

  LicensePage := CreateInputFilePage(TokenPage.ID, CustomMessage('LicTitle'), CustomMessage('LicDesc'), CustomMessage('LicIntro'));
  LicensePage.Add(CustomMessage('LicLabel'), CustomMessage('LicFilter'), '.json');
end;

function NextButtonClick(CurPageID: Integer): Boolean;
begin
  Result := True;
  if (CurPageID = TokenPage.ID) and (Trim(TokenPage.Values[0]) = '') and
     not FileExists(ExpandConstant('{app}\.env')) then
  begin
    MsgBox(CustomMessage('TokenRequired'), mbError, MB_OK);
    Result := False;
  end;
end;

function ReadTextFile(FileName: String): String;
var
  S: AnsiString;
begin
  Result := '';
  if LoadStringFromFile(FileName, S) then
  begin
    Result := String(S);
    if Copy(Result, 1, 3) = #$EF#$BB#$BF then
      Delete(Result, 1, 3);
    Result := Trim(Result);
  end;
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  Params, TokenFile, Detail: String;
  ResultCode: Integer;
begin
  if CurStep <> ssPostInstall then Exit;

  TokenFile := '';
  if Trim(TokenPage.Values[0]) <> '' then
  begin
    TokenFile := ExpandConstant('{tmp}\ghcr-token.txt');
    SaveStringToFile(TokenFile, Trim(TokenPage.Values[0]), False);
  end;

  Params := '-NoProfile -ExecutionPolicy Bypass -File "' + ExpandConstant('{app}\scripts\setup.ps1') + '"' +
            ' -InstallDir "' + ExpandConstant('{app}') + '"' +
            ' -ImageTag "{#AppVersion}" -GhcrUser "{#GhcrUser}" -Lang ' + ActiveLanguage;
  if TokenFile <> '' then
    Params := Params + ' -TokenFile "' + TokenFile + '"';
  if Trim(LicensePage.Values[0]) <> '' then
    Params := Params + ' -LicenseFile "' + Trim(LicensePage.Values[0]) + '"';

  WizardForm.StatusLabel.Caption := CustomMessage('Running');
  if Exec('powershell.exe', Params, ExpandConstant('{app}'), SW_SHOW, ewWaitUntilTerminated, ResultCode) and (ResultCode = 0) then
    SetupStatus := ReadTextFile(ExpandConstant('{app}\install-status.txt'))
  else
    SetupStatus := 'failed';
  if TokenFile <> '' then
    DeleteFile(TokenFile);

  MachineCode := ReadTextFile(ExpandConstant('{app}\machine-code.txt'));
  WallUrl := ReadTextFile(ExpandConstant('{app}\wall-url.txt'));
  if WallUrl = '' then
    WallUrl := 'http://localhost:8088/';
  { First line: ok | not-installed | logged-out | https-disabled | failed; then the message }
  TailscaleStatus := ReadTextFile(ExpandConstant('{app}\tailscale-status.txt'));
  if SetupStatus = 'license-error' then
  begin
    Detail := ReadTextFile(ExpandConstant('{app}\install-detail.txt'));
    if Pos(#13, Detail) > 0 then
      LicenseReason := Copy(Detail, 1, Pos(#13, Detail) - 1)
    else if Pos(#10, Detail) > 0 then
      LicenseReason := Copy(Detail, 1, Pos(#10, Detail) - 1)
    else
      LicenseReason := Detail;
  end;
end;

{ The Tailscale message without its status line }
function TailscaleMessage: String;
var
  P: Integer;
begin
  Result := TailscaleStatus;
  P := Pos(#10, Result);
  if P > 0 then
    Result := Trim(Copy(Result, P + 1, Length(Result)));
end;

function IsReady: Boolean;
begin
  Result := SetupStatus = 'ready';
end;

procedure CurPageChanged(CurPageID: Integer);
begin
  if CurPageID <> wpFinished then Exit;
  if (SetupStatus = 'ready') and (Copy(TailscaleStatus, 1, 2) = 'ok') then
    WizardForm.FinishedLabel.Caption := FmtMessage(CustomMessage('FinishReady'), [WallUrl])
  else if SetupStatus = 'ready' then
    WizardForm.FinishedLabel.Caption := FmtMessage(CustomMessage('FinishReadyNoHttps'), [WallUrl, TailscaleMessage])
  else if SetupStatus = 'needs-license' then
    WizardForm.FinishedLabel.Caption := FmtMessage(CustomMessage('FinishNeedsLicense'), [MachineCode])
  else if SetupStatus = 'license-error' then
    WizardForm.FinishedLabel.Caption := FmtMessage(CustomMessage('FinishLicenseError'), [LicenseReason, MachineCode])
  else
    WizardForm.FinishedLabel.Caption := FmtMessage(CustomMessage('FinishFailed'), [ExpandConstant('{app}\logs\setup.log')]);
  WizardForm.FinishedLabel.AutoSize := False;
  WizardForm.FinishedLabel.Height := ScaleY(220);
end;
