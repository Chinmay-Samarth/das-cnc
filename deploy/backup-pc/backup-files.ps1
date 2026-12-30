<#
.SYNOPSIS
  Nightly (02:30) on the Backup PC: pull uploaded files (PDFs/images) and optional Tally backup
  from read-only shares on the Main Server. Does NOT use /MIR so accidental deletions on the
  server are not mirrored into the backup.
  NOTE: Never share or pull .env files over SMB; back up .env in a password manager / encrypted USB.
#>
. (Join-Path $PSScriptRoot 'backup-pc-config.ps1')

try {
  Assert-BackupPcConfigured
  Write-Log '=== nightly file pull start ==='

  $storageDst = Join-Path $PcBackup.FilesDir 'storage'
  New-Item -ItemType Directory -Force -Path $storageDst | Out-Null

  if ($PcBackup.StorageShare -and $PcBackup.StorageShare -notmatch 'SERVER_IP_HERE') {
    if (-not (Test-Path $PcBackup.StorageShare)) {
      throw "Storage share $($PcBackup.StorageShare) is not reachable (check SMB credentials/network)."
    }
    $code = Invoke-Native 'robocopy.exe' @(
      $PcBackup.StorageShare, $storageDst, '/E', '/R:2', '/W:5', '/NP', '/NFL', '/NDL', '/XF', '*.part'
    )
    if ($code -ge 8) { throw "robocopy storage failed with exit code $code" }
    Write-Log "Storage pull OK (robocopy code $code)"
  } else {
    Write-Log 'StorageShare not configured; skipped.'
  }

  if ($PcBackup.TallyShare) {
    $tallyDst = Join-Path $PcBackup.FilesDir 'tally'
    New-Item -ItemType Directory -Force -Path $tallyDst | Out-Null
    if (-not (Test-Path $PcBackup.TallyShare)) {
      throw "Tally share $($PcBackup.TallyShare) is not reachable."
    }
    $code = Invoke-Native 'robocopy.exe' @(
      $PcBackup.TallyShare, $tallyDst, '/E', '/R:2', '/W:5', '/NP', '/NFL', '/NDL'
    )
    if ($code -ge 8) { throw "robocopy tally failed with exit code $code" }
    Write-Log "Tally pull OK (robocopy code $code)"
  }

  Set-Content -Path (Join-Path $PcBackup.LogDir 'last-files-success.txt') -Value (Get-Date -Format o)
  Write-Log '=== nightly file pull done ==='
} catch {
  Write-BackupFailure $_.Exception.Message
  exit 1
}
