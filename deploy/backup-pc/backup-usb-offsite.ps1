<#
.SYNOPSIS
  Weekly manual/plugged-in offsite copy (Copy #3) on the Backup PC:
  Creates an AES-256 encrypted 7-Zip archive of the latest logical dump + E:\files (uploads + Tally),
  verifies it with `7z t`, writes it to the external USB drive, and keeps the last $KeepOffsite archives.

.EXAMPLE
  .\backup-usb-offsite.ps1
  .\backup-usb-offsite.ps1 -Target G:\dascnc-offsite
#>
param(
  [string]$Target
)
. (Join-Path $PSScriptRoot 'backup-pc-config.ps1')

if (-not $Target) { $Target = $PcBackup.OffsiteUsbTarget }
$localTmp = $null

try {
  Write-Log '=== offsite USB copy start ==='
  if (-not (Test-Path $PcBackup.SevenZip)) { throw "7-Zip not found at $($PcBackup.SevenZip)" }
  if (-not (Test-Path $PcBackup.OffsitePass)) { throw "Passphrase file missing at $($PcBackup.OffsitePass); run setup-backup-pc.ps1 first." }
  if (-not (Test-Path (Split-Path $Target -Qualifier))) { throw "USB drive for $Target is not plugged in." }
  New-Item -ItemType Directory -Force -Path $Target | Out-Null

  $latestDump = Get-ChildItem $PcBackup.DumpDir -Filter 'dascnc_*.dump' -ErrorAction SilentlyContinue |
                Sort-Object LastWriteTime -Descending | Select-Object -First 1
  if (-not $latestDump) { throw "No weekly dump found in $($PcBackup.DumpDir). Run backup-dump.ps1 first." }

  $pass = (Get-Content $PcBackup.OffsitePass -Raw).Trim()
  $stamp = Get-Date -Format 'yyyyMMdd_HHmm'
  $localTmp = Join-Path $PcBackup.DumpDir "dascnc_offsite_$stamp.7z"

  $sources = @($latestDump.FullName)
  if (Test-Path $PcBackup.FilesDir) { $sources += $PcBackup.FilesDir }

  $code = Invoke-Native $PcBackup.SevenZip (@('a', '-t7z', '-mx=3', '-mhe=on', "-p$pass", '-bd', $localTmp) + $sources)
  if ($code -ne 0) { throw "7-Zip archive failed with code $code" }

  $code = Invoke-Native $PcBackup.SevenZip @('t', "-p$pass", '-bd', $localTmp)
  if ($code -ne 0) { throw '7-Zip archive integrity test failed' }

  $destFile = Join-Path $Target (Split-Path $localTmp -Leaf)
  Copy-Item -LiteralPath $localTmp -Destination $destFile -Force
  Remove-Item -LiteralPath $localTmp -Force
  Write-Log ("Offsite USB archive OK: {0} ({1:N0} MB)" -f $destFile, ((Get-Item $destFile).Length / 1MB))

  Get-ChildItem $Target -Filter 'dascnc_offsite_*.7z' -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending |
    Select-Object -Skip $PcBackup.KeepOffsite |
    ForEach-Object {
      Write-Log "Removing old offsite archive $($_.Name)"
      Remove-Item -LiteralPath $_.FullName -Force
    }

  Write-Log '=== offsite USB copy done — safely eject USB drive and store off-site ==='
} catch {
  if ($localTmp -and (Test-Path $localTmp)) { Remove-Item -LiteralPath $localTmp -Force -ErrorAction SilentlyContinue }
  Write-BackupFailure $_.Exception.Message
  exit 1
}
