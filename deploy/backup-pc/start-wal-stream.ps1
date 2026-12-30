<#
.SYNOPSIS
  Continuous WAL stream runner (invoked by NSSM service DasCncWalStream or Task Scheduler).
#>
. (Join-Path $PSScriptRoot 'backup-pc-config.ps1')

Assert-BackupPcConfigured
New-Item -ItemType Directory -Force -Path $PcBackup.WalDir | Out-Null

$pgReceiveWal = Join-Path $PcBackup.PgBin 'pg_receivewal.exe'
Write-Log "Starting pg_receivewal from $($PcBackup.ServerHost):$($PcBackup.ServerPort) slot=$($PcBackup.SlotName) -> $($PcBackup.WalDir)"

& $pgReceiveWal `
  -h $PcBackup.ServerHost `
  -p "$($PcBackup.ServerPort)" `
  -U 'repl' `
  -S $PcBackup.SlotName `
  -D $PcBackup.WalDir `
  -w `
  --verbose

$code = $LASTEXITCODE
Write-BackupFailure "pg_receivewal exited with code $code"
exit $code
