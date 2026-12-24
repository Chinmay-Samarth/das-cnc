<#
.SYNOPSIS
  Apply new files from server\migrations to the local dascnc database, then
  re-apply grants and reload the PostgREST schema cache.

.DESCRIPTION
  Applied files are tracked in public.schema_migrations so each runs once.
  After a restore from Supabase, run with -MarkAllApplied first: the cloud
  database already contains every existing migration.

  Each file runs in one transaction together with its schema_migrations row, so a
  failing file leaves no partial changes and is retried on the next run. Migration
  files must therefore not contain BEGIN;/COMMIT; or statements that cannot run in a
  transaction (CREATE INDEX CONCURRENTLY, VACUUM).

  Before applying anything, a pg_dump of the database is written to -BackupDir
  (newest -KeepBackups kept). Restore one with:
    pg_restore -h 127.0.0.1 -U postgres -d dascnc --clean --if-exists <dump>

  .\apply-migrations.ps1                 # back up, then apply pending
  .\apply-migrations.ps1 -ListPending    # show pending files, change nothing
  .\apply-migrations.ps1 -SkipBackup     # apply pending without the pre-migration dump
  .\apply-migrations.ps1 -MarkAllApplied # record all as applied without running
#>
param(
  [string]$Psql = 'C:\Program Files\PostgreSQL\17\bin\psql.exe',
  [string]$Database = 'dascnc',
  [string]$Owner = 'dascnc_owner',
  [string]$MigrationsDir = 'C:\apps\das-cnc\server\migrations',
  [string]$BackupDir = 'C:\apps\backups\db\pre-migration',
  [int]$KeepBackups = 10,
  [switch]$MarkAllApplied,
  [switch]$ListPending,
  [switch]$SkipBackup
)

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path

if (-not $env:PGPASSWORD -and -not $env:PGPASSFILE) {
  $secure = Read-Host "Password for $Owner" -AsSecureString
  $env:PGPASSWORD = [Runtime.InteropServices.Marshal]::PtrToStringAuto(
    [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure))
}

function Invoke-Psql([string[]]$PsqlArgs) {
  & $Psql -h 127.0.0.1 -U $Owner -d $Database -v ON_ERROR_STOP=1 @PsqlArgs
  if ($LASTEXITCODE -ne 0) { throw "psql failed: $($PsqlArgs -join ' ')" }
}

function Get-AppliedSet {
  $set = @{}
  $exists = & $Psql -h 127.0.0.1 -U $Owner -d $Database -At -c "SELECT to_regclass('public.schema_migrations') IS NOT NULL;"
  if ($LASTEXITCODE -ne 0) { throw 'psql failed reading schema_migrations' }
  if ("$exists".Trim() -ne 't') { return $set }
  $applied = & $Psql -h 127.0.0.1 -U $Owner -d $Database -At -c 'SELECT filename FROM public.schema_migrations;'
  if ($LASTEXITCODE -ne 0) { throw 'psql failed reading schema_migrations' }
  foreach ($name in $applied) { if ($name) { $set[$name.Trim()] = $true } }
  return $set
}

function Backup-Database {
  $pgDump = Join-Path (Split-Path -Parent $Psql) 'pg_dump.exe'
  $pgRestore = Join-Path (Split-Path -Parent $Psql) 'pg_restore.exe'
  New-Item -ItemType Directory -Force -Path $BackupDir | Out-Null
  $dump = Join-Path $BackupDir ("{0}_pre-migration_{1}.dump" -f $Database, (Get-Date -Format 'yyyyMMdd_HHmmss'))
  $tmp = "$dump.part"

  Write-Host "backup $dump"
  & $pgDump -h 127.0.0.1 -U $Owner -d $Database --format=custom --compress=6 "--file=$tmp"
  if ($LASTEXITCODE -ne 0) { Remove-Item $tmp -ErrorAction SilentlyContinue; throw "pg_dump exited with $LASTEXITCODE; no migrations applied" }
  # A dump that pg_restore cannot list is useless; check before relying on it
  & $pgRestore -l $tmp | Out-Null
  if ($LASTEXITCODE -ne 0) { Remove-Item $tmp -ErrorAction SilentlyContinue; throw 'Pre-migration dump is unreadable; no migrations applied' }
  Move-Item $tmp $dump -Force

  Get-ChildItem $BackupDir -Filter "$($Database)_pre-migration_*.dump" |
    Sort-Object LastWriteTime -Descending |
    Select-Object -Skip $KeepBackups |
    ForEach-Object { Remove-Item -LiteralPath $_.FullName -Force }
}

$appliedSet = Get-AppliedSet
$pending = @(Get-ChildItem $MigrationsDir -Filter *.sql | Sort-Object Name | Where-Object { -not $appliedSet.ContainsKey($_.Name) })

if ($ListPending) {
  if ($pending.Count -eq 0) { Write-Host 'No pending migrations.' }
  else {
    Write-Host "$($pending.Count) pending migration(s):"
    foreach ($file in $pending) { Write-Host "  $($file.Name)" }
  }
  return
}

Invoke-Psql @('-q', '-c', 'CREATE TABLE IF NOT EXISTS public.schema_migrations (filename text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());')

if ($pending.Count -gt 0 -and -not $MarkAllApplied -and -not $SkipBackup) { Backup-Database }

$count = 0
foreach ($file in $pending) {
  $safe = $file.Name.Replace("'", "''")
  $record = "INSERT INTO public.schema_migrations (filename) VALUES ('$safe') ON CONFLICT DO NOTHING;"
  if ($MarkAllApplied) {
    Write-Host "mark  $($file.Name)"
    Invoke-Psql @('-q', '-c', $record)
  } else {
    Write-Host "apply $($file.Name)"
    Invoke-Psql @('-q', '--single-transaction', '-f', $file.FullName, '-c', $record)
  }
  $count++
}

Invoke-Psql @('-q', '-f', (Join-Path $here 'grants.sql'))
Write-Host "Done: $count migration(s) $(if ($MarkAllApplied) { 'marked' } else { 'applied' }); grants re-applied; PostgREST schema reloaded."
