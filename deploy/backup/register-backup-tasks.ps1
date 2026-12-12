<#
.SYNOPSIS
  One-time setup of DasCNC backups on the server (elevated PowerShell).

  - Writes the password file used by the backup jobs (pgpass format) and the
    offsite archive passphrase into C:\apps\backups\.secrets, readable only by
    SYSTEM and Administrators
  - Registers the scheduled tasks (run as SYSTEM):
      DasCNC\Backup nightly       daily 02:00          backup-nightly.ps1
      DasCNC\Backup base weekly   Sunday 03:00         backup-weekly-base.ps1
      DasCNC\Backup offsite       Sunday 04:00         backup-offsite.ps1
      DasCNC\Backup restore test  1st of month 05:00   restore-test.ps1
  - Sets the machine env DASCNC_OFFSITE_TARGET

  -OffsiteTarget: a USB folder like E:\dascnc-offsite is simplest. For a share on
  another PC, the offsite task must run as a user that can write to the share:
  change its "Run as" user in Task Scheduler after this script.

  .\register-backup-tasks.ps1 -OffsiteTarget E:\dascnc-offsite
#>
param(
  [Parameter(Mandatory = $true)][string]$OffsiteTarget,
  [string]$ScriptDir = 'C:\apps\das-cnc\deploy\backup'
)

$ErrorActionPreference = 'Stop'
$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw 'Run this in an elevated (Administrator) PowerShell.'
}

$secretsDir = 'C:\apps\backups\.secrets'
New-Item -ItemType Directory -Force -Path $secretsDir | Out-Null
icacls $secretsDir /inheritance:r /grant:r 'SYSTEM:(OI)(CI)F' 'Administrators:(OI)(CI)F' | Out-Null

function Read-Secret([string]$Prompt) {
  $secure = Read-Host $Prompt -AsSecureString
  [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure))
}
function Escape-PgPass([string]$Value) { $Value.Replace('\', '\\').Replace(':', '\:') }

$ownerPw = Read-Secret 'Password for dascnc_owner (nightly pg_dump)'
$superPw = Read-Secret 'Password for postgres (base backup + restore test)'
@(
  "127.0.0.1:5432:*:dascnc_owner:$(Escape-PgPass $ownerPw)",
  "127.0.0.1:5432:*:postgres:$(Escape-PgPass $superPw)"
) | Set-Content -Encoding ascii -Path (Join-Path $secretsDir 'pgpass.conf')
Write-Host 'Wrote pgpass.conf'

$passFile = Join-Path $secretsDir 'offsite-passphrase.txt'
if (-not (Test-Path $passFile)) {
  $bytes = New-Object byte[] 24
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $passphrase = [Convert]::ToBase64String($bytes)
  Set-Content -Encoding ascii -Path $passFile -Value $passphrase
  Write-Host ''
  Write-Host 'Offsite archive passphrase (write it down and keep it OFF this server):' -ForegroundColor Yellow
  Write-Host "  $passphrase" -ForegroundColor Yellow
  Write-Host ''
} else {
  Write-Host 'Offsite passphrase already exists; kept.'
}

[Environment]::SetEnvironmentVariable('DASCNC_OFFSITE_TARGET', $OffsiteTarget, 'Machine')

$tasks = @(
  @{ Name = 'DasCNC\Backup nightly';      Script = 'backup-nightly.ps1';     Schedule = @('/SC', 'DAILY', '/ST', '02:00') },
  @{ Name = 'DasCNC\Backup base weekly';  Script = 'backup-weekly-base.ps1'; Schedule = @('/SC', 'WEEKLY', '/D', 'SUN', '/ST', '03:00') },
  @{ Name = 'DasCNC\Backup offsite';      Script = 'backup-offsite.ps1';     Schedule = @('/SC', 'WEEKLY', '/D', 'SUN', '/ST', '04:00') },
  @{ Name = 'DasCNC\Backup restore test'; Script = 'restore-test.ps1';       Schedule = @('/SC', 'MONTHLY', '/D', '1', '/ST', '05:00') }
)
foreach ($t in $tasks) {
  $scriptPath = Join-Path $ScriptDir $t.Script
  if (-not (Test-Path $scriptPath)) { throw "Missing $scriptPath" }
  $action = "powershell.exe -NoProfile -ExecutionPolicy Bypass -File $scriptPath"
  & schtasks.exe /Create /TN $t.Name /TR $action @($t.Schedule) /RU SYSTEM /RL HIGHEST /F | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "schtasks failed for $($t.Name)" }
  Write-Host "Registered: $($t.Name)"
}

Write-Host ''
Write-Host 'Run each once now to check (logs in C:\apps\logs\backup):'
Write-Host '  schtasks /Run /TN "DasCNC\Backup nightly"'
Write-Host '  schtasks /Run /TN "DasCNC\Backup base weekly"'
Write-Host 'Failures are written to Event Viewer > Windows Logs > Application, source DasCncBackup.'
