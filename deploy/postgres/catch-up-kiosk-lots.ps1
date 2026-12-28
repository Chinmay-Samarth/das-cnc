<#
.SYNOPSIS
  Catch up lots made from the lot card kiosk / manual entry on the local dascnc database:
  posts their missing raw material backflush and rebuilds employee efficiency.

.DESCRIPTION
  Runs catch-up-kiosk-lots.sql in one transaction. Safe to run more than once: a lot is
  never backflushed twice for the same raw material. Lots made before the month of a raw
  material's latest opening stock count are skipped for it (the count already reflects them).
  A raw material whose stock would go below zero is left for a later run.

  Before changing anything a pg_dump is written to -BackupDir (same folder as migrations).

  .\catch-up-kiosk-lots.ps1 -DryRun      # show what would change, change nothing
  .\catch-up-kiosk-lots.ps1              # back up, then apply
  .\catch-up-kiosk-lots.ps1 -SkipBackup  # apply without the dump
#>
param(
  [string]$Psql = 'C:\Program Files\PostgreSQL\17\bin\psql.exe',
  [string]$Database = 'dascnc',
  [string]$Owner = 'dascnc_owner',
  [string]$PgPassFile = 'C:\apps\backups\.secrets\pgpass.conf',
  [string]$BackupDir = 'C:\apps\backups\db\pre-migration',
  [switch]$DryRun,
  [switch]$SkipBackup
)

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$sql = Join-Path $here 'catch-up-kiosk-lots.sql'
if (-not (Test-Path $Psql)) { throw "psql not found at $Psql (pass -Psql <path to psql.exe>)" }

if (-not $env:PGPASSWORD -and -not $env:PGPASSFILE) {
  if (Test-Path $PgPassFile) {
    $env:PGPASSFILE = $PgPassFile
  } else {
    $secure = Read-Host "Password for $Owner" -AsSecureString
    $env:PGPASSWORD = [Runtime.InteropServices.Marshal]::PtrToStringAuto(
      [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure))
  }
}

if (-not $DryRun -and -not $SkipBackup) {
  $pgDump = Join-Path (Split-Path -Parent $Psql) 'pg_dump.exe'
  New-Item -ItemType Directory -Force -Path $BackupDir | Out-Null
  $dump = Join-Path $BackupDir ("{0}_pre-kiosk-catchup_{1}.dump" -f $Database, (Get-Date -Format 'yyyyMMdd_HHmmss'))
  Write-Host "backup $dump"
  & $pgDump -h 127.0.0.1 -U $Owner -d $Database --format=custom --compress=6 "--file=$dump"
  if ($LASTEXITCODE -ne 0) { throw "pg_dump exited with $LASTEXITCODE; nothing was changed" }
}

$commit = if ($DryRun) { '0' } else { '1' }
& $Psql -h 127.0.0.1 -U $Owner -d $Database -v ON_ERROR_STOP=1 -v "commit=$commit" -P pager=off -f $sql
if ($LASTEXITCODE -ne 0) { throw "Catch-up failed (psql exit $LASTEXITCODE); nothing was changed" }

if (-not $DryRun) {
  Write-Host 'Done. Reload the stock and employee pages to see the backflush and efficiency.'
}
