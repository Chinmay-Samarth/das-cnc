<#
.SYNOPSIS
  Weekly (Sunday 04:00): encrypted copy of the latest dump + uploaded files to an
  offsite target, because everything else lives on the server's single SSD.

  -Target can be a USB drive folder (E:\dascnc-offsite) or a share on another
  PC (\\OFFICE-PC\dascnc-offsite). The archive is 7-Zip AES-256 with encrypted
  file names; the passphrase is in C:\apps\backups\.secrets\offsite-passphrase.txt.
  Keep a copy of that passphrase somewhere safe off the server: without it the
  offsite archives cannot be opened.

  Restore: 7z x dascnc_offsite_<stamp>.7z  (asks for the passphrase)
#>
param(
  [string]$Target = $env:DASCNC_OFFSITE_TARGET
)
. (Join-Path $PSScriptRoot 'backup-common.ps1')

try {
  Write-Log '=== offsite copy start ==='
  if (-not $Target) { throw 'No offsite target. Set machine env DASCNC_OFFSITE_TARGET or pass -Target.' }
  if (-not (Test-Path $Target)) { throw "Offsite target $Target is not reachable (USB unplugged or share offline?)" }
  if (-not (Test-Path $Backup.SevenZip)) { throw "7-Zip not found at $($Backup.SevenZip)" }
  if (-not (Test-Path $Backup.OffsitePass)) { throw "Passphrase file $($Backup.OffsitePass) missing; run register-backup-tasks.ps1" }

  $latest = Get-ChildItem $Backup.DailyDir -Filter 'dascnc_*.dump' | Sort-Object LastWriteTime -Descending | Select-Object -First 1
  if (-not $latest) { throw 'No nightly dump found to copy' }
  if ($latest.LastWriteTime -lt (Get-Date).AddDays(-2)) { throw "Latest dump $($latest.Name) is older than 2 days; nightly backup is not running" }

  $pass = (Get-Content $Backup.OffsitePass -Raw).Trim()
  $stamp = Get-Date -Format 'yyyyMMdd_HHmm'
  $localTmp = Join-Path $Backup.Root "dascnc_offsite_$stamp.7z"

  $sources = @($latest.FullName)
  if (Test-Path $Backup.StorageDst) { $sources += $Backup.StorageDst }

  $code = Invoke-Native $Backup.SevenZip (@('a', '-t7z', '-mx=3', '-mhe=on', "-p$pass", '-bd', $localTmp) + $sources)
  if ($code -ne 0) { throw "7-Zip exited with $code" }
  $code = Invoke-Native $Backup.SevenZip @('t', "-p$pass", '-bd', $localTmp)
  if ($code -ne 0) { throw '7-Zip test of the new archive failed' }

  Copy-Item -LiteralPath $localTmp -Destination $Target -Force
  Remove-Item -LiteralPath $localTmp -Force
  Write-Log ("Offsite archive written to {0}" -f (Join-Path $Target (Split-Path $localTmp -Leaf)))

  Remove-OldItems $Target 'dascnc_offsite_*.7z' $Backup.KeepOffsite
  Write-BackupMetric 'offsite'
  Write-Log '=== offsite copy done ==='
} catch {
  if ($localTmp -and (Test-Path $localTmp)) { Remove-Item -LiteralPath $localTmp -Force }
  Write-BackupFailure $_.Exception.Message
  exit 1
}
