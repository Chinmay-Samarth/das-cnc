<#
.SYNOPSIS
  Prepare the Main Server (PostgreSQL 17 + Firewall + optional Read-Only Storage Share)
  so the LAN Backup PC can pull WAL streams, incremental base backups, dumps, and files.

.DESCRIPTION
  Run in an elevated PowerShell on the Main Server once the Backup PC has a static LAN IP.
  What this script does:
    1. Creates/updates least-privilege Postgres roles: `repl` (REPLICATION) and `dumper` (pg_read_all_data).
    2. Updates `dascnc.conf` to listen on the LAN (instead of localhost only).
    3. Adds `BACKUP_IP/32` SCRAM rules to `pg_hba.conf`.
    4. Replaces the blanket TCP 5432 Block rule with an Allow rule scoped ONLY to `BACKUP_IP`.
       (Windows Firewall's default inbound policy blocks all other IPs.)
    5. Optionally creates a read-only SMB share `DasCncStorage` for uploaded files (NEVER `.env`).
    6. Restarts `postgresql-x64-17`.

  After the Backup PC's `pg_receivewal` service is running and verified, run this script
  again with `-DisableLocalWalArchive` so local WAL copies stop duplicating onto the 512 GB SSD.

.EXAMPLE
  .\enable-backup-pc.ps1 -BackupIp 192.168.1.50 -ShareStorage
  .\enable-backup-pc.ps1 -BackupIp 192.168.1.50 -DisableLocalWalArchive
#>
param(
  [string]$BackupIp = 'BACKUP_IP_HERE',
  [string]$ListenAddresses = '*',
  [string]$DataDir = 'C:\Program Files\PostgreSQL\17\data',
  [string]$PgBin = 'C:\Program Files\PostgreSQL\17\bin',
  [string]$ServiceName = 'postgresql-x64-17',
  [string]$Database = 'dascnc',
  [string]$StorageRoot = 'C:\apps\das-cnc-data\storage',
  [string]$ShareName = 'DasCncStorage',
  [string]$PullUser = 'svc_backup_pull',
  [switch]$ShareStorage,
  [switch]$DisableLocalWalArchive
)

$ErrorActionPreference = 'Stop'

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw 'Run this script in an elevated (Administrator) PowerShell.'
}

if ($BackupIp -eq 'BACKUP_IP_HERE' -or -not ([System.Net.IPAddress]::TryParse($BackupIp, [ref]$null))) {
  throw "Provide a valid static LAN IP for the Backup PC via -BackupIp (got '$BackupIp')."
}

$psql = Join-Path $PgBin 'psql.exe'
if (-not (Test-Path $psql)) { throw "psql.exe not found at $psql" }
$dascncConf = Join-Path $DataDir 'dascnc.conf'
$hbaPath = Join-Path $DataDir 'pg_hba.conf'
if (-not (Test-Path $dascncConf)) { throw "dascnc.conf not found at $dascncConf. Run configure-postgres.ps1 first." }
if (-not (Test-Path $hbaPath)) { throw "pg_hba.conf not found at $hbaPath" }

function New-RandomPassword([int]$Bytes = 24) {
  $b = New-Object byte[] $Bytes
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b)
  return ([Convert]::ToBase64String($b) -replace '[+/=:]', '')
}

# 1. Create / update repl and dumper roles (skipped if only toggling archive_mode)
$replPw = $null
$dumperPw = $null
if (-not $DisableLocalWalArchive) {
  if (-not $env:PGPASSWORD -and -not $env:PGPASSFILE) {
    $sec = Read-Host 'Password for postgres superuser' -AsSecureString
    $env:PGPASSWORD = [Runtime.InteropServices.Marshal]::PtrToStringAuto(
      [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec))
  }

  $replPw = New-RandomPassword 24
  $dumperPw = New-RandomPassword 24

  $sql = @"
SET password_encryption = 'scram-sha-256';
DO `$`$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'repl') THEN
    CREATE ROLE repl WITH LOGIN REPLICATION NOSUPERUSER NOCREATEDB NOCREATEROLE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'dumper') THEN
    CREATE ROLE dumper WITH LOGIN BYPASSRLS NOSUPERUSER NOCREATEDB NOCREATEROLE;
  END IF;
END
`$`$;
ALTER ROLE repl PASSWORD '$replPw';
ALTER ROLE dumper PASSWORD '$dumperPw';
GRANT pg_read_all_data TO dumper;
GRANT pg_monitor TO dumper;
GRANT CONNECT ON DATABASE $Database TO dumper;
CREATE EXTENSION IF NOT EXISTS pg_stat_statements WITH SCHEMA extensions;
"@

  $sql | & $psql -h 127.0.0.1 -U postgres -d $Database -v ON_ERROR_STOP=1 -q
  if ($LASTEXITCODE -ne 0) { throw 'Failed to create/update backup roles in Postgres.' }
  Write-Host 'Configured Postgres roles: repl, dumper (and ensured pg_stat_statements extension).'
}

# 2. Update dascnc.conf (listen_addresses + optional archive_mode = off)
$conf = Get-Content $dascncConf -Raw
$conf = [regex]::Replace($conf, "(?m)^listen_addresses\s*=\s*'[^']*'", "listen_addresses = '$ListenAddresses'")
if ($DisableLocalWalArchive) {
  $conf = [regex]::Replace($conf, "(?m)^archive_mode\s*=\s*\w+", 'archive_mode = off')
  Write-Host 'Set archive_mode = off in dascnc.conf (local WAL archiving disabled).'
}
Set-Content -Path $dascncConf -Value $conf -Encoding utf8
Write-Host "Updated listen_addresses = '$ListenAddresses' in $dascncConf"

# 3. Update pg_hba.conf idempotently for Backup PC
$markerStart = '# >>> DasCNC Backup PC (managed by enable-backup-pc.ps1)'
$markerEnd   = '# <<< DasCNC Backup PC'
$hba = Get-Content $hbaPath -Raw
$pattern = [regex]::Escape($markerStart) + '[\s\S]*?' + [regex]::Escape($markerEnd) + '\r?\n?'
$hba = [regex]::Replace($hba, $pattern, '').TrimEnd()

$block = @"

$markerStart
host    replication     repl            $BackupIp/32            scram-sha-256
host    $Database       dumper          $BackupIp/32            scram-sha-256
$markerEnd
"@
Set-Content -Path $hbaPath -Value ($hba + "`r`n" + $block + "`r`n") -Encoding ascii
Write-Host "Updated $hbaPath to allow repl and dumper from $BackupIp/32."

# 4. Windows Firewall: remove blanket Block on 5432 (Block always overrides Allow in Windows Firewall)
#    and allow TCP 5432 ONLY from $BackupIp.
Get-NetFirewallRule -DisplayName 'DasCNC Block Postgres 5432' -ErrorAction SilentlyContinue | Remove-NetFirewallRule
Get-NetFirewallRule -DisplayName 'DasCNC Allow Postgres 5432 from Backup PC' -ErrorAction SilentlyContinue | Remove-NetFirewallRule
New-NetFirewallRule `
  -DisplayName 'DasCNC Allow Postgres 5432 from Backup PC' `
  -Direction Inbound -Protocol TCP -LocalPort 5432 `
  -RemoteAddress $BackupIp -Action Allow -Profile Any | Out-Null
Write-Host "Windows Firewall: TCP 5432 allowed ONLY from $BackupIp (all other inbound 5432 blocked by default policy)."

# 5. Optional read-only SMB share for uploaded files (NEVER .env)
$pullPw = $null
if ($ShareStorage) {
  if (-not (Test-Path $StorageRoot)) {
    New-Item -ItemType Directory -Force -Path $StorageRoot | Out-Null
  }
  $existingUser = Get-LocalUser -Name $PullUser -ErrorAction SilentlyContinue
  $pullPw = New-RandomPassword 20
  $secPull = ConvertTo-SecureString $pullPw -AsPlainText -Force
  if (-not $existingUser) {
    New-LocalUser -Name $PullUser -Password $secPull -PasswordNeverExpires -UserMayNotChangePassword -Description 'Read-only pull user for DasCNC Backup PC' | Out-Null
  } else {
    Set-LocalUser -Name $PullUser -Password $secPull
  }
  icacls $StorageRoot /grant "${PullUser}:(OI)(CI)R" | Out-Null

  $existingShare = Get-SmbShare -Name $ShareName -ErrorAction SilentlyContinue
  if ($existingShare) { Remove-SmbShare -Name $ShareName -Force }
  New-SmbShare -Name $ShareName -Path $StorageRoot -ReadAccess $PullUser -Description 'DasCNC uploads (read-only for Backup PC)' | Out-Null
  Write-Host "Created read-only SMB share \\$env:COMPUTERNAME\$ShareName for user $PullUser."
}

# 6. Restart Postgres so listen_addresses / shared_preload_libraries / archive_mode take effect
Restart-Service $ServiceName
Write-Host "Restarted $ServiceName."

if ($replPw -and $dumperPw) {
  Write-Host ''
  Write-Host '=== SAVE THESE CREDENTIALS FOR THE BACKUP PC (shown once) ===' -ForegroundColor Yellow
  Write-Host "repl password:   $replPw" -ForegroundColor Yellow
  Write-Host "dumper password: $dumperPw" -ForegroundColor Yellow
  if ($pullPw) {
    Write-Host "$PullUser SMB password: $pullPw" -ForegroundColor Yellow
  }
  Write-Host '=============================================================' -ForegroundColor Yellow
}
