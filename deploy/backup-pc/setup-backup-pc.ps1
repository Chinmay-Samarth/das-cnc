<#
.SYNOPSIS
  One-time setup on the old Backup PC (run in an elevated PowerShell).

.DESCRIPTION
  1. Creates E:\wal, E:\base, E:\dump, E:\files\storage, E:\files\tally, E:\logs, E:\.secrets
  2. Prompts for `repl` and `dumper` passwords (from enable-backup-pc.ps1 on the server)
     and writes a locked E:\.secrets\pgpass.conf + generates E:\.secrets\offsite-passphrase.txt
  3. Creates the replication slot `backup_slot` on the Main Server
  4. Registers continuous WAL streaming (`DasCncWalStream` via NSSM, or Startup Task fallback)
  5. Registers Windows Scheduled Tasks for nightly base backup, nightly file pull,
     weekly logical dump, and daily health check.
#>
. (Join-Path $PSScriptRoot 'backup-pc-config.ps1')

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw 'Run setup-backup-pc.ps1 in an elevated (Administrator) PowerShell.'
}

Assert-BackupPcConfigured

$pgReceiveWal = Join-Path $PcBackup.PgBin 'pg_receivewal.exe'
if (-not (Test-Path $pgReceiveWal)) {
  throw "PostgreSQL 17 client tools not found at $($PcBackup.PgBin). Install PostgreSQL 17 (Command Line Tools) first."
}

# 1. Create folder structure and lock secrets
foreach ($d in $PcBackup.WalDir, $PcBackup.BaseDir, $PcBackup.DumpDir,
               (Join-Path $PcBackup.FilesDir 'storage'),
               (Join-Path $PcBackup.FilesDir 'tally'),
               $PcBackup.LogDir, $PcBackup.SecretsDir) {
  New-Item -ItemType Directory -Force -Path $d | Out-Null
}
icacls $PcBackup.SecretsDir /inheritance:r /grant:r 'SYSTEM:(OI)(CI)F' 'Administrators:(OI)(CI)F' | Out-Null

function Read-Secret([string]$Prompt) {
  $sec = Read-Host $Prompt -AsSecureString
  return [Runtime.InteropServices.Marshal]::PtrToStringAuto(
    [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec))
}
function Escape-PgPass([string]$Value) { $Value.Replace('\', '\\').Replace(':', '\:') }

$replPw   = Read-Secret 'Password for Postgres role repl (from Main Server)'
$dumperPw = Read-Secret 'Password for Postgres role dumper (from Main Server)'

@(
  "$($PcBackup.ServerHost):$($PcBackup.ServerPort):replication:repl:$(Escape-PgPass $replPw)",
  "$($PcBackup.ServerHost):$($PcBackup.ServerPort):$($PcBackup.Database):dumper:$(Escape-PgPass $dumperPw)"
) | Set-Content -Encoding ascii -Path $PcBackup.PgPass
Write-Host "Wrote $($PcBackup.PgPass)"

if (-not (Test-Path $PcBackup.OffsitePass)) {
  $bytes = New-Object byte[] 24
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $passphrase = [Convert]::ToBase64String($bytes)
  Set-Content -Encoding ascii -Path $PcBackup.OffsitePass -Value $passphrase
  Write-Host ''
  Write-Host 'Offsite USB 7-Zip passphrase (save in password manager OFF this PC):' -ForegroundColor Yellow
  Write-Host "  $passphrase" -ForegroundColor Yellow
  Write-Host ''
}

# 2. Create replication slot (idempotent: --if-not-exists is supported in PG 17)
Write-Host "Creating replication slot '$($PcBackup.SlotName)' on $($PcBackup.ServerHost)..."
$code = Invoke-Native $pgReceiveWal @(
  '-h', $PcBackup.ServerHost, '-p', "$($PcBackup.ServerPort)",
  '-U', 'repl', '-S', $PcBackup.SlotName, '--create-slot', '--if-not-exists', '-w')
if ($code -ne 0) {
  throw "Could not create replication slot (exit $code). Check ServerHost, firewall 5432, pg_hba.conf, and repl password."
}

# 3. Install continuous WAL stream as a service (NSSM preferred, Task Scheduler fallback)
$walScript = Join-Path $PSScriptRoot 'start-wal-stream.ps1'
if (Test-Path $PcBackup.NssmExe) {
  $nssm = $PcBackup.NssmExe
  $svc = Get-Service -Name 'DasCncWalStream' -ErrorAction SilentlyContinue
  if ($svc) {
    Stop-Service 'DasCncWalStream' -ErrorAction SilentlyContinue
    & $nssm remove 'DasCncWalStream' confirm | Out-Null
  }
  & $nssm install 'DasCncWalStream' 'powershell.exe' "-NoProfile -ExecutionPolicy Bypass -File `"$walScript`"" | Out-Null
  & $nssm set 'DasCncWalStream' AppDirectory $PSScriptRoot | Out-Null
  & $nssm set 'DasCncWalStream' AppStdout (Join-Path $PcBackup.LogDir 'wal-stream-stdout.log') | Out-Null
  & $nssm set 'DasCncWalStream' AppStderr (Join-Path $PcBackup.LogDir 'wal-stream-stderr.log') | Out-Null
  & $nssm set 'DasCncWalStream' AppRotateFiles 1 | Out-Null
  & $nssm set 'DasCncWalStream' AppRotateBytes 10485760 | Out-Null
  & $nssm set 'DasCncWalStream' Start SERVICE_AUTO_START | Out-Null
  & $nssm set 'DasCncWalStream' AppExit Default Restart | Out-Null
  & $nssm set 'DasCncWalStream' AppRestartDelay 10000 | Out-Null
  Start-Service 'DasCncWalStream'
  Write-Host 'Installed and started NSSM service: DasCncWalStream'
} else {
  $action = "powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$walScript`""
  & schtasks.exe /Create /TN 'DasCNC\Backup PC - WAL Stream' /TR $action /SC ONSTART /RU SYSTEM /RL HIGHEST /F | Out-Null
  & schtasks.exe /Run /TN 'DasCNC\Backup PC - WAL Stream' | Out-Null
  Write-Host 'Registered and started Task Scheduler job: DasCNC\Backup PC - WAL Stream (install NSSM for auto-restart on crash).'
}

# 4. Register scheduled backup & health tasks
$tasks = @(
  @{ Name = 'DasCNC\Backup PC - Base Nightly';  Script = 'backup-base.ps1';  Schedule = @('/SC', 'DAILY',  '/ST', '02:00') },
  @{ Name = 'DasCNC\Backup PC - Files Nightly'; Script = 'backup-files.ps1'; Schedule = @('/SC', 'DAILY',  '/ST', '02:30') },
  @{ Name = 'DasCNC\Backup PC - Dump Weekly';   Script = 'backup-dump.ps1';  Schedule = @('/SC', 'WEEKLY', '/D', 'SUN', '/ST', '03:30') },
  @{ Name = 'DasCNC\Backup PC - Health Check';  Script = 'check-health.ps1'; Schedule = @('/SC', 'DAILY',  '/ST', '08:00') }
)

foreach ($t in $tasks) {
  $scriptPath = Join-Path $PSScriptRoot $t.Script
  if (-not (Test-Path $scriptPath)) { throw "Missing $scriptPath" }
  $action = "powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$scriptPath`""
  & schtasks.exe /Create /TN $t.Name /TR $action @($t.Schedule) /RU SYSTEM /RL HIGHEST /F | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "Failed to register $($t.Name)" }
  Write-Host "Registered: $($t.Name)"
}

Write-Host ''
Write-Host 'Setup complete! Run your first full base backup now to test:' -ForegroundColor Green
Write-Host '  schtasks /Run /TN "DasCNC\Backup PC - Base Nightly"' -ForegroundColor Green
Write-Host '  schtasks /Run /TN "DasCNC\Backup PC - Dump Weekly"' -ForegroundColor Green
Write-Host '  schtasks /Run /TN "DasCNC\Backup PC - Health Check"' -ForegroundColor Green
