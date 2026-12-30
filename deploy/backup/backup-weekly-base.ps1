<#
.SYNOPSIS
  Weekly (Sunday 03:00): pg_basebackup + WAL archive cleanup.

  Base backups plus the continuous WAL archive in C:\apps\backups\wal allow a
  point-in-time restore to any minute since the oldest kept base backup
  (3 kept = roughly the last 14-21 days). WAL files older than that base
  backup are no longer needed and are deleted.
#>
. (Join-Path $PSScriptRoot 'backup-common.ps1')

try {
  Write-Log '=== weekly base backup start ==='
  New-Item -ItemType Directory -Force -Path $Backup.BaseDir | Out-Null

  $target = Join-Path $Backup.BaseDir ("base_{0}" -f (Get-Date -Format 'yyyyMMdd_HHmm'))
  $code = Invoke-Native (Join-Path $Backup.PgBin 'pg_basebackup.exe') @(
    '-h', '127.0.0.1', '-U', 'postgres',
    '-D', $target, '--format=tar', '--gzip', '--wal-method=stream',
    '--checkpoint=fast', '--label=dascnc-weekly', '--no-password')
  if ($code -ne 0) {
    if (Test-Path $target) { Remove-Item -LiteralPath $target -Recurse -Force }
    throw "pg_basebackup exited with $code"
  }

  # pg_verifybackup only reads tar backups from PostgreSQL 18; check the pieces exist instead
  foreach ($part in 'base.tar.gz', 'pg_wal.tar.gz', 'backup_manifest') {
    if (-not (Test-Path (Join-Path $target $part))) { throw "Base backup incomplete: $part missing in $target" }
  }
  $sizeMb = (Get-ChildItem $target -File | Measure-Object Length -Sum).Sum / 1MB
  Write-Log ("Base backup OK: {0} ({1:N0} MB)" -f $target, $sizeMb)

  Remove-OldItems $Backup.BaseDir 'base_*' $Backup.KeepBase

  $oldest = Get-ChildItem $Backup.BaseDir -Directory -Filter 'base_*' | Sort-Object CreationTime | Select-Object -First 1
  if ($oldest -and (Test-Path $Backup.WalDir)) {
    $cutoff = $oldest.CreationTime.AddHours(-1)
    $stale = Get-ChildItem $Backup.WalDir -File | Where-Object { $_.LastWriteTime -lt $cutoff }
    $stale | Remove-Item -Force
    Write-Log "Removed $(@($stale).Count) archived WAL file(s) older than $cutoff"
  }

  Write-BackupMetric 'weekly_base'
  Write-Log '=== weekly base backup done ==='
} catch {
  Write-BackupFailure $_.Exception.Message
  exit 1
}
