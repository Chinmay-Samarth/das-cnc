<#
.SYNOPSIS
  Monthly (1st, 05:00): prove the latest nightly dump actually restores.

  Restores into a scratch database dascnc_restoretest as postgres, compares row
  counts of key tables with the live database, then drops the scratch database.
  The same steps restore production after a disaster:
    createdb -h 127.0.0.1 -U postgres -O dascnc_owner dascnc
    pg_restore -h 127.0.0.1 -U postgres -d dascnc --exit-on-error <dump>
    psql -h 127.0.0.1 -U postgres -d dascnc -f C:\apps\das-cnc\deploy\postgres\db-setup.sql
    psql -h 127.0.0.1 -U dascnc_owner -d dascnc -f C:\apps\das-cnc\deploy\postgres\grants.sql
  For a point-in-time restore (e.g. "as of 14:05 before the bad delete"), use the
  latest base_* folder plus C:\apps\backups\wal with restore_command and
  recovery_target_time; see docs for PostgreSQL "Point-in-Time Recovery".
#>
param(
  [string]$DumpFile
)
. (Join-Path $PSScriptRoot 'backup-common.ps1')

$scratch = 'dascnc_restoretest'
$psql = Join-Path $Backup.PgBin 'psql.exe'
$tables = @('employees', 'attendance_records', 'invoices', 'suppliers', 'master_records', 'sync_state')

function Get-Count([string]$Db, [string]$Table) {
  $ErrorActionPreference = 'Continue'
  $out = & $psql -h 127.0.0.1 -U postgres -d $Db -At --no-password -c "SELECT count(*) FROM public.`"$Table`";" 2>$null
  if ($LASTEXITCODE -ne 0) { return $null }
  return [long]($out | Select-Object -First 1)
}

try {
  Write-Log '=== restore test start ==='
  if (-not $DumpFile) {
    $latest = Get-ChildItem $Backup.DailyDir -Filter 'dascnc_*.dump' | Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if (-not $latest) { throw 'No nightly dump found' }
    $DumpFile = $latest.FullName
  }
  Write-Log "Testing $DumpFile"

  $code = Invoke-Native $psql @('-h', '127.0.0.1', '-U', 'postgres', '-d', 'postgres', '--no-password', '-v', 'ON_ERROR_STOP=1', '-q',
    '-c', "DROP DATABASE IF EXISTS $scratch;", '-c', "CREATE DATABASE $scratch OWNER dascnc_owner TEMPLATE template0;")
  if ($code -ne 0) { throw 'Could not create scratch database' }

  $started = Get-Date
  $code = Invoke-Native (Join-Path $Backup.PgBin 'pg_restore.exe') @(
    '-h', '127.0.0.1', '-U', 'postgres', '-d', $scratch, '--no-password', '--exit-on-error', '--jobs=4', $DumpFile)
  if ($code -ne 0) { throw "pg_restore failed with $code" }
  Write-Log ("Restored in {0:N0} s" -f ((Get-Date) - $started).TotalSeconds)

  # Live keeps changing after the dump, so restored counts may be lower but never wildly off
  $problems = @()
  foreach ($t in $tables) {
    $restored = Get-Count $scratch $t
    $live = Get-Count $Backup.Database $t
    if ($null -eq $live) { continue }
    Write-Log "  $t  restored $restored  live $live"
    if ($null -eq $restored) { $problems += "$t missing in restore" }
    elseif ($restored -gt $live -or ($live -gt 100 -and $restored -lt $live * 0.9)) { $problems += "$t restored $restored vs live $live" }
  }
  if ($problems) { throw ($problems -join '; ') }

  Set-Content -Path (Join-Path $Backup.Root 'last-restore-test-success.txt') -Value "$(Get-Date -Format o) $DumpFile"
  Write-BackupMetric 'restore_test'
  Write-Log '=== restore test passed ==='
} catch {
  Write-BackupFailure "restore test: $($_.Exception.Message)"
  $failed = $true
} finally {
  Invoke-Native $psql @('-h', '127.0.0.1', '-U', 'postgres', '-d', 'postgres', '--no-password', '-q',
    '-c', "DROP DATABASE IF EXISTS $scratch;") | Out-Null
}
if ($failed) { exit 1 }
