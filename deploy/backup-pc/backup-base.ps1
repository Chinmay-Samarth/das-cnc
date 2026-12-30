<#
.SYNOPSIS
  Nightly (02:00) on the Backup PC: PostgreSQL 17 base backup (Full on Sunday, Incremental Mon-Sat)
  plus automatic 2-chain retention and pg_archivecleanup on E:\wal.
#>
. (Join-Path $PSScriptRoot 'backup-pc-config.ps1')

$target = $null
try {
  Assert-BackupPcConfigured
  Write-Log '=== nightly base backup start ==='
  New-Item -ItemType Directory -Force -Path $PcBackup.BaseDir | Out-Null

  $stamp = Get-Date -Format 'yyyy-MM-dd_HHmm'
  $isSun = (Get-Date).DayOfWeek -eq 'Sunday'

  $prev = Get-ChildItem $PcBackup.BaseDir -Directory -ErrorAction SilentlyContinue |
          Where-Object { Test-Path (Join-Path $_.FullName 'backup_manifest') } |
          Sort-Object Name | Select-Object -Last 1

  $doFull = $isSun -or (-not $prev)
  $prefix = if ($doFull) { 'FULL' } else { 'INC' }
  $target = Join-Path $PcBackup.BaseDir ("{0}_{1}" -f $prefix, $stamp)

  $opts = @(
    '-h', $PcBackup.ServerHost,
    '-p', "$($PcBackup.ServerPort)",
    '-U', 'repl',
    '-D', $target,
    '-c', 'spread',
    "--max-rate=$($PcBackup.MaxRate)",
    '-w'
  )
  if (-not $doFull) {
    Write-Log "Mode: INCREMENTAL from $($prev.Name)"
    $opts += @('-i', (Join-Path $prev.FullName 'backup_manifest'))
  } else {
    Write-Log 'Mode: FULL base backup'
  }

  $code = Invoke-Native (Join-Path $PcBackup.PgBin 'pg_basebackup.exe') $opts
  if ($code -ne 0) { throw "pg_basebackup exited with $code" }

  if (-not (Test-Path (Join-Path $target 'backup_manifest'))) {
    throw "backup_manifest missing in $target"
  }

  $sizeMb = ((Get-ChildItem $target -Recurse -File | Measure-Object Length -Sum).Sum) / 1MB
  Write-Log ("Base backup OK: {0} ({1:N0} MB)" -f (Split-Path $target -Leaf), $sizeMb)

  # Retention: keep the newest $KeepFullChains FULL backups and all incrementals after the oldest kept FULL
  $fulls = @(Get-ChildItem $PcBackup.BaseDir -Directory -Filter 'FULL_*' |
             Where-Object { Test-Path (Join-Path $_.FullName 'backup_manifest') } |
             Sort-Object Name -Descending)

  if ($fulls.Count -gt $PcBackup.KeepFullChains) {
    $oldestKept = $fulls[$PcBackup.KeepFullChains - 1]
    $staleDirs = Get-ChildItem $PcBackup.BaseDir -Directory |
                 Where-Object { $_.CreationTime -lt $oldestKept.CreationTime }
    foreach ($dir in $staleDirs) {
      Write-Log "Removing expired backup folder $($dir.Name)"
      Remove-Item -LiteralPath $dir.FullName -Recurse -Force
    }

    # Prune WAL segments older than the oldest kept FULL backup
    $labelFile = Join-Path $oldestKept.FullName 'backup_label'
    if (Test-Path $labelFile) {
      $match = Get-Content $labelFile | Select-String 'START WAL LOCATION:.*\(file ([0-9A-F]+)\)'
      if ($match) {
        $oldestWal = $match.Matches[0].Groups[1].Value
        Write-Log "Running pg_archivecleanup on $($PcBackup.WalDir) keeping from $oldestWal"
        $cleanCode = Invoke-Native (Join-Path $PcBackup.PgBin 'pg_archivecleanup.exe') @($PcBackup.WalDir, $oldestWal)
        if ($cleanCode -ne 0) { Write-Log "WARNING: pg_archivecleanup exited with $cleanCode" }
      }
    }
  }

  Set-Content -Path (Join-Path $PcBackup.LogDir 'last-base-success.txt') -Value (Get-Date -Format o)
  Write-Log '=== nightly base backup done ==='
} catch {
  if ($target -and (Test-Path $target)) {
    Remove-Item -LiteralPath $target -Recurse -Force -ErrorAction SilentlyContinue
  }
  Write-BackupFailure $_.Exception.Message
  exit 1
}
