<#
.SYNOPSIS
  Install PostgREST as a Windows service (NSSM) listening on 127.0.0.1:3010.

.DESCRIPTION
  Prerequisites:
    - postgrest.exe downloaded from https://github.com/PostgREST/postgrest/releases
      (Windows x64 zip) into C:\apps\tools\postgrest\
    - roles.sql applied (authenticator password known)
    - PGRST_JWT_SECRET chosen (same value goes in server\.env)

  Run elevated:
    .\configure-postgrest.ps1 -AuthenticatorPassword '...' -JwtSecret '...'
#>
param(
  [Parameter(Mandatory = $true)][string]$AuthenticatorPassword,
  [Parameter(Mandatory = $true)][string]$JwtSecret,
  [string]$PostgrestDir = 'C:\apps\tools\postgrest',
  [string]$Nssm = 'C:\apps\tools\nssm\win64\nssm.exe',
  [string]$ServiceAccount = '.\svc_dascnc',
  [string]$ServiceAccountPassword = '',
  [string]$LogDir = 'C:\apps\logs\postgrest',
  [string]$PostgresService = 'postgresql-x64-16',
  [string]$PgBin = 'C:\Program Files\PostgreSQL\16\bin'
)

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path

if ($JwtSecret.Length -lt 64) { throw 'JwtSecret must be at least 64 characters.' }
$exe = Join-Path $PostgrestDir 'postgrest.exe'
if (-not (Test-Path $exe)) { throw "postgrest.exe not found at $exe" }
if (-not (Test-Path $Nssm)) { throw "nssm.exe not found at $Nssm" }
if (-not (Test-Path (Join-Path $PgBin 'libpq.dll'))) { throw "libpq.dll not found in $PgBin (postgrest.exe needs it)" }
$localUser = $ServiceAccount -replace '^\.\\', ''
if (-not (Get-LocalUser -Name $localUser -ErrorAction SilentlyContinue)) {
  throw "Windows user $localUser not found. Create it first (plan.md Phase B4)."
}

New-Item -ItemType Directory -Force -Path $LogDir | Out-Null

$encodedPassword = [Uri]::EscapeDataString($AuthenticatorPassword)
$template = Get-Content (Join-Path $here 'postgrest.conf.template') -Raw
$conf = $template.
  Replace('CHANGE_ME_AUTHENTICATOR_PASSWORD', $encodedPassword).
  Replace('CHANGE_ME_PGRST_JWT_SECRET', $JwtSecret)
$confPath = Join-Path $PostgrestDir 'postgrest.conf'
Set-Content -Path $confPath -Value $conf -Encoding ASCII

icacls $confPath /inheritance:r | Out-Null
$aclAccount = $ServiceAccount -replace '^\.\\', "$env:COMPUTERNAME\"
icacls $confPath /grant:r 'Administrators:F' 'SYSTEM:F' "${aclAccount}:R" | Out-Null

if (Get-Service DasCncPostgrest -ErrorAction SilentlyContinue) {
  Stop-Service DasCncPostgrest -Force -ErrorAction SilentlyContinue
  & $Nssm remove DasCncPostgrest confirm | Out-Null
}
& $Nssm install DasCncPostgrest $exe $confPath
& $Nssm set DasCncPostgrest AppDirectory $PostgrestDir
& $Nssm set DasCncPostgrest AppEnvironmentExtra "PATH=$PgBin;$env:SystemRoot\system32;$env:SystemRoot"
if ($ServiceAccountPassword) {
  & $Nssm set DasCncPostgrest ObjectName $ServiceAccount $ServiceAccountPassword
}
& $Nssm set DasCncPostgrest AppStdout (Join-Path $LogDir 'stdout.log')
& $Nssm set DasCncPostgrest AppStderr (Join-Path $LogDir 'stderr.log')
& $Nssm set DasCncPostgrest AppRotateFiles 1
& $Nssm set DasCncPostgrest AppRotateBytes 10485760
& $Nssm set DasCncPostgrest Start SERVICE_AUTO_START
& $Nssm set DasCncPostgrest DependOnService $PostgresService
& $Nssm set DasCncPostgrest AppExit Default Restart
& $Nssm set DasCncPostgrest AppRestartDelay 5000
Start-Service DasCncPostgrest

Start-Sleep -Seconds 3
try {
  $r = Invoke-WebRequest -Uri 'http://127.0.0.1:3010/' -UseBasicParsing -TimeoutSec 5
  Write-Host "PostgREST responded: HTTP $($r.StatusCode)"
} catch {
  Write-Host "PostgREST check: $($_.Exception.Message) (401 is expected without a JWT)"
}
