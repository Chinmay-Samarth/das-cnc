<#
.SYNOPSIS
  Nightly (02:00): pg_dump of dascnc + mirror of uploaded files.

  - C:\apps\backups\db\daily\dascnc_<stamp>.dump   (keep 14)
  - Sundays also copied to db\weekly                (keep 8)
  - robocopy /MIR of STORAGE_ROOT to C:\apps\backups\storage
#>
. (Join-Path $PSScriptRoot 'backup-common.ps1')

try {
  Write-Log '=== nightly backup start ==='
  foreach ($d in $Backup.DailyDir, $Backup.WeeklyDir, $Backup.StorageDst) {
    New-Item -ItemType Directory -Force -Path $d | Out-Null
  }

  $stamp = Get-Date -Format 'yyyyMMdd_HHmm'
  $dump = Join-Path $Backup.DailyDir "dascnc_$stamp.dump"
  $tmp = "$dump.part"

  $code = Invoke-Native (Join-Path $Backup.PgBin 'pg_dump.exe') @(
    '-h', '127.0.0.1', '-U', 'dascnc_owner', '-d', $Backup.Database,
    '--format=custom', '--compress=6', "--file=$tmp")
  if ($code -ne 0) { throw "pg_dump exited with $code" }

  # A dump that pg_restore cannot list is useless; check before keeping it
  $code = Invoke-Native (Join-Path $Backup.PgBin 'pg_restore.exe') @('--list', $tmp)
  if ($code -ne 0) { throw 'pg_restore --list could not read the new dump' }
  Move-Item -LiteralPath $tmp -Destination $dump -Force
  Write-Log ("Dump OK: {0} ({1:N1} MB)" -f $dump, ((Get-Item $dump).Length / 1MB))

  if ((Get-Date).DayOfWeek -eq 'Sunday') {
    Copy-Item -LiteralPath $dump -Destination $Backup.WeeklyDir -Force
    Write-Log 'Copied to weekly'
  }
  Remove-OldItems $Backup.DailyDir 'dascnc_*.dump' $Backup.KeepDaily
  Remove-OldItems $Backup.WeeklyDir 'dascnc_*.dump' $Backup.KeepWeekly
  Get-ChildItem $Backup.DailyDir -Filter '*.part' -ErrorAction SilentlyContinue | Remove-Item -Force

  if (Test-Path $Backup.StorageSrc) {
    $code = Invoke-Native 'robocopy.exe' @(
      $Backup.StorageSrc, $Backup.StorageDst, '/MIR', '/R:2', '/W:5', '/NP', '/NFL', '/NDL', '/XF', '*.part')
    # robocopy: 0-7 = success (files copied / extra files removed), 8+ = failure
    if ($code -ge 8) { throw "robocopy exited with $code" }
    Write-Log "Storage mirror OK (robocopy code $code)"
  } else {
    Write-Log "Storage folder $($Backup.StorageSrc) not found; skipped mirror"
  }

  Set-Content -Path (Join-Path $Backup.Root 'last-nightly-success.txt') -Value (Get-Date -Format o)
  Write-BackupMetric 'nightly'
  Write-Log '=== nightly backup done ==='
} catch {
  Write-BackupFailure $_.Exception.Message
  exit 1
}
