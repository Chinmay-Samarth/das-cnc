<#
.SYNOPSIS
  Point-in-Time Recovery (PITR) helper on the Backup PC (for monthly restore drills or disaster recovery).

.DESCRIPTION
  1. Finds the latest FULL_* backup and every INC_* backup after it in chronological order.
  2. Combines them with `pg_combinebackup` into -RestoreDir (default E:\restore).
  3. Copies E:\wal to E:\restore-wal and strips `.partial` from the newest WAL file in the copy.
  4. Configures E:\restore\postgresql.conf (port 5433, restore_command, optional -TargetTime)
     and creates recovery.signal.
  5. Prints the exact `pg_ctl` start/stop commands to verify row counts.

.EXAMPLE
  # Restore to the very latest transaction in WAL:
  .\restore-pitr.ps1

  # Restore to a specific point in time (IST):
  .\restore-pitr.ps1 -TargetTime '2027-01-15 10:30:00+05:30'
#>
param(
  [string]$RestoreDir = 'E:\restore',
  [string]$WalWorkDir = 'E:\restore-wal',
  [string]$TargetTime = '',
  [int]$Port = 5433
)
. (Join-Path $PSScriptRoot 'backup-pc-config.ps1')

if (Test-Path $RestoreDir) { throw "$RestoreDir already exists. Remove or stop any old test cluster first." }
if (Test-Path $WalWorkDir) { Remove-Item -LiteralPath $WalWorkDir -Recurse -Force }

$latestFull = Get-ChildItem $PcBackup.BaseDir -Directory -Filter 'FULL_*' |
              Where-Object { Test-Path (Join-Path $_.FullName 'backup_manifest') } |
              Sort-Object Name | Select-Object -Last 1
if (-not $latestFull) { throw "No valid FULL_* backup found in $($PcBackup.BaseDir)" }

$chain = @($latestFull.FullName)
$incs = Get-ChildItem $PcBackup.BaseDir -Directory -Filter 'INC_*' |
        Where-Object {
          (Test-Path (Join-Path $_.FullName 'backup_manifest')) -and
          ($_.CreationTime -gt $latestFull.CreationTime)
        } | Sort-Object Name
foreach ($inc in $incs) { $chain += $inc.FullName }

Write-Host 'Combining backup chain:' -ForegroundColor Cyan
$chain | ForEach-Object { Write-Host "  $_" }

$combineExe = Join-Path $PcBackup.PgBin 'pg_combinebackup.exe'
$code = Invoke-Native $combineExe ($chain + @('-o', $RestoreDir))
if ($code -ne 0) { throw "pg_combinebackup failed with exit code $code" }

Write-Host "Copying WAL files to $WalWorkDir..." -ForegroundColor Cyan
New-Item -ItemType Directory -Force -Path $WalWorkDir | Out-Null
Copy-Item (Join-Path $PcBackup.WalDir '*') $WalWorkDir -Force
Get-ChildItem $WalWorkDir -Filter '*.partial' | ForEach-Object {
  $clean = $_.Name -replace '\.partial$', ''
  Rename-Item -LiteralPath $_.FullName -NewName $clean
}

$escapedWal = $WalWorkDir.Replace('\', '\\')
$recoveryLines = @(
  '',
  '# >>> PITR recovery settings (restore-pitr.ps1)',
  "port = $Port",
  "listen_addresses = 'localhost'",
  "archive_mode = off",
  "restore_command = 'copy `"$escapedWal\\%f`" `"%p`"'"
)
if ($TargetTime) {
  $recoveryLines += "recovery_target_time = '$TargetTime'"
  $recoveryLines += "recovery_target_action = 'pause'"
}
Add-Content -Path (Join-Path $RestoreDir 'postgresql.conf') -Value ($recoveryLines -join "`r`n")
New-Item -ItemType File -Force -Path (Join-Path $RestoreDir 'recovery.signal') | Out-Null

$pgCtl = Join-Path $PcBackup.PgBin 'pg_ctl.exe'
$psql  = Join-Path $PcBackup.PgBin 'psql.exe'
Write-Host ''
Write-Host 'Restore directory prepared! Next steps:' -ForegroundColor Green
Write-Host "  1. Start restored cluster:  & '$pgCtl' -D '$RestoreDir' -l '$RestoreDir\restore.log' start"
Write-Host "  2. Verify row counts:       & '$psql' -h 127.0.0.1 -p $Port -U postgres -d $($PcBackup.Database) -c `"SELECT count(*) FROM public.invoices; SELECT count(*) FROM public.attendance_records;`""
Write-Host "  3. Stop & clean up test:    & '$pgCtl' -D '$RestoreDir' stop"
Write-Host "                              Remove-Item -Recurse -Force '$RestoreDir', '$WalWorkDir'"
