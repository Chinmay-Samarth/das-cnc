<#
.SYNOPSIS
  Apply DasCNC PostgreSQL 17 settings after running the EDB installer.

.DESCRIPTION
  - Copies dascnc.conf next to postgresql.conf and includes it
  - Replaces pg_hba.conf with loopback-only SCRAM rules
  - Creates the WAL archive folder and grants the Postgres service account write access
  - Restarts the PostgreSQL service

  Run in an elevated PowerShell on the server:
    cd C:\apps\das-cnc\deploy\postgres
    .\configure-postgres.ps1
#>
param(
  [string]$DataDir = 'C:\Program Files\PostgreSQL\17\data',
  [string]$ServiceName = 'postgresql-x64-17',
  [string]$WalArchiveDir = 'C:\apps\backups\wal'
)

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path

if (-not (Test-Path (Join-Path $DataDir 'postgresql.conf'))) {
  throw "postgresql.conf not found in $DataDir. Install PostgreSQL 17 with data directory $DataDir first."
}

New-Item -ItemType Directory -Force -Path $WalArchiveDir | Out-Null
foreach ($dir in 'C:\apps\backups\db', 'C:\apps\backups\basebackup', 'C:\apps\backups\storage') {
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
}

# Postgres service runs as NETWORK SERVICE by default (EDB installer)
$svc = Get-CimInstance Win32_Service -Filter "Name='$ServiceName'"
if (-not $svc) { throw "Service $ServiceName not found." }
$account = $svc.StartName
Write-Host "Postgres service account: $account"
icacls $WalArchiveDir /grant "${account}:(OI)(CI)M" | Out-Null

Copy-Item (Join-Path $here 'dascnc.conf') (Join-Path $DataDir 'dascnc.conf') -Force

$confPath = Join-Path $DataDir 'postgresql.conf'
$conf = Get-Content $confPath -Raw
if ($conf -notmatch "include_if_exists\s*=\s*'dascnc.conf'") {
  Add-Content -Path $confPath -Value "`r`ninclude_if_exists = 'dascnc.conf'`r`n"
  Write-Host 'Added include_if_exists = dascnc.conf'
}

$hbaPath = Join-Path $DataDir 'pg_hba.conf'
Copy-Item $hbaPath "$hbaPath.installer-default" -Force
Copy-Item (Join-Path $here 'pg_hba.conf') $hbaPath -Force
Write-Host 'Replaced pg_hba.conf (backup: pg_hba.conf.installer-default)'

Restart-Service $ServiceName
Write-Host "Restarted $ServiceName. Verify with:"
Write-Host "  & 'C:\Program Files\PostgreSQL\17\bin\psql.exe' -U postgres -h 127.0.0.1 -c 'SHOW shared_buffers; SHOW listen_addresses; SHOW archive_mode;'"
