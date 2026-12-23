<#
.SYNOPSIS
  One-time setup of git auto deploy on the server (elevated PowerShell, as the
  Windows user that can already "git pull" in C:\apps\das-cnc).

  - Reads the InvoiceOCR folder, Python and port from its NSSM service
  - Writes C:\apps\tools\auto-deploy.json
  - Checks that git can fetch both repos as this user
  - Registers "DasCNC\Auto deploy": every N minutes, runs whether or not you are
    logged on, with highest privileges (needed to restart services)

  .\register-auto-deploy.ps1
  .\register-auto-deploy.ps1 -IntervalMinutes 5

  Remove: schtasks /Delete /TN "DasCNC\Auto deploy" /F
#>
param(
  [string]$AppDir = 'C:\apps\das-cnc',
  [string]$OcrService = 'InvoiceOCR',
  [int]$IntervalMinutes = 2,
  [string]$Nssm = 'C:\apps\tools\nssm\win64\nssm.exe',
  [string]$ConfigFile = 'C:\apps\tools\auto-deploy.json'
)

$ErrorActionPreference = 'Stop'
$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw 'Run this in an elevated (Administrator) PowerShell.'
}
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name

function Get-NssmValue([string]$Service, [string]$Key) {
  $prev = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  # nssm prints UTF-16; strip the NULs PowerShell leaves behind
  $v = (& $Nssm get $Service $Key 2>$null | Out-String) -replace "`0", ''
  $ErrorActionPreference = $prev
  $v.Trim()
}

function Test-Fetch([string]$Dir) {
  $prev = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  $env:GIT_TERMINAL_PROMPT = '0'
  $out = & git -C $Dir fetch origin 2>&1 | Out-String
  $code = $LASTEXITCODE
  $ErrorActionPreference = $prev
  if ($code -ne 0) { throw "git fetch failed in $Dir as $user. Fix git access for this user first.`n$out" }
  Write-Host "git fetch OK: $Dir"
}

if (-not (Get-Command git.exe -ErrorAction SilentlyContinue)) { throw 'git is not on PATH for this user.' }
if (-not (Get-Command npm.cmd -ErrorAction SilentlyContinue)) { throw 'npm is not on PATH for this user.' }
if (-not (Test-Path (Join-Path $AppDir '.git'))) { throw "$AppDir is not a git checkout." }
Test-Fetch $AppDir

$ocrDir = ''
$ocrPython = ''
$ocrHealth = 'http://127.0.0.1:8000/health'
if (Get-Service $OcrService -ErrorAction SilentlyContinue) {
  $ocrDir = Get-NssmValue $OcrService 'AppDirectory'
  $ocrApp = Get-NssmValue $OcrService 'Application'
  $ocrParams = Get-NssmValue $OcrService 'AppParameters'
  if ($ocrApp) {
    $py = Join-Path (Split-Path $ocrApp -Parent) 'python.exe'
    if (Test-Path $py) { $ocrPython = $py }
  }
  if ($ocrParams -match '--port[ =](\d+)') { $ocrHealth = "http://127.0.0.1:$($Matches[1])/health" }
  if ($ocrDir -and (Test-Path (Join-Path $ocrDir '.git'))) {
    Test-Fetch $ocrDir
  } else {
    Write-Warning "$OcrService folder '$ocrDir' is not a git checkout; OCR will not auto deploy."
  }
} else {
  Write-Warning "Service $OcrService not found; OCR will not auto deploy."
}

New-Item -ItemType Directory -Force -Path (Split-Path $ConfigFile) | Out-Null
[ordered]@{
  AppDir       = $AppDir
  OcrDir       = $ocrDir
  OcrService   = $OcrService
  OcrPython    = $ocrPython
  OcrHealthUrl = $ocrHealth
} | ConvertTo-Json | Set-Content -Encoding utf8 $ConfigFile
Write-Host "Wrote $ConfigFile"
Get-Content $ConfigFile | Write-Host

# Check the password once before handing it to Task Scheduler; a wrong one locks the account
$secure = Read-Host "Windows password for $user (the task runs as this user)" -AsSecureString
$password = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure))
Add-Type -AssemblyName System.DirectoryServices.AccountManagement
$ctx = New-Object DirectoryServices.AccountManagement.PrincipalContext('Machine')
if (-not $ctx.ValidateCredentials(($user -split '\\')[-1], $password)) { throw 'Wrong password; task not registered.' }

$script = Join-Path $AppDir 'deploy\auto-deploy\auto-deploy.ps1'
$action = "powershell.exe -NoProfile -ExecutionPolicy Bypass -File $script"
$prev = $ErrorActionPreference
$ErrorActionPreference = 'Continue'
& schtasks.exe /Create /TN 'DasCNC\Auto deploy' /TR $action /SC MINUTE /MO $IntervalMinutes /RU $user /RP $password /RL HIGHEST /F | Out-Null
$code = $LASTEXITCODE
$ErrorActionPreference = $prev
$password = $null
if ($code -ne 0) { throw 'schtasks failed to register the task.' }

Write-Host ''
Write-Host "Registered 'DasCNC\Auto deploy' (every $IntervalMinutes min, as $user)."
Write-Host 'Push to the branch this checkout is on and it deploys within a few minutes.'
Write-Host 'Log:        C:\apps\logs\deploy\auto-deploy_<yyyyMM>.log'
Write-Host 'Deploy now: schtasks /Run /TN "DasCNC\Auto deploy"'
