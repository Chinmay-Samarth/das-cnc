<#
.SYNOPSIS
  Weekly (Sunday 03:30) on the Backup PC: logical pg_dump of dascnc for single-table recovery.
  Verifies readability with pg_restore --list and keeps the newest $KeepDumps files.
#>
. (Join-Path $PSScriptRoot 'backup-pc-config.ps1')

$tmp = $null
try {
  Assert-BackupPcConfigured
  Write-Log '=== weekly logical dump start ==='
  New-Item -ItemType Directory -Force -Path $PcBackup.DumpDir | Out-Null

  $stamp = Get-Date -Format 'yyyyMMdd_HHmm'
  $dump  = Join-Path $PcBackup.DumpDir "dascnc_$stamp.dump"
  $tmp   = "$dump.part"

  $code = Invoke-Native (Join-Path $PcBackup.PgBin 'pg_dump.exe') @(
    '-h', $PcBackup.ServerHost,
    '-p', "$($PcBackup.ServerPort)",
    '-U', 'dumper',
    '-d', $PcBackup.Database,
    '--format=custom', '--compress=6', "--file=$tmp", '-w'
  )
  if ($code -ne 0) { throw "pg_dump exited with $code" }

  $code = Invoke-Native (Join-Path $PcBackup.PgBin 'pg_restore.exe') @('--list', $tmp)
  if ($code -ne 0) { throw 'pg_restore --list failed; dump may be corrupt' }

  Move-Item -LiteralPath $tmp -Destination $dump -Force
  $sizeMb = (Get-Item $dump).Length / 1MB
  Write-Log ("Dump OK: {0} ({1:N1} MB)" -f (Split-Path $dump -Leaf), $sizeMb)

  Get-ChildItem $PcBackup.DumpDir -Filter 'dascnc_*.dump' -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending |
    Select-Object -Skip $PcBackup.KeepDumps |
    ForEach-Object {
      Write-Log "Removing old dump $($_.Name)"
      Remove-Item -LiteralPath $_.FullName -Force
    }

  Set-Content -Path (Join-Path $PcBackup.LogDir 'last-dump-success.txt') -Value (Get-Date -Format o)
  Write-Log '=== weekly logical dump done ==='
} catch {
  if ($tmp -and (Test-Path $tmp)) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }
  Write-BackupFailure $_.Exception.Message
  exit 1
}
