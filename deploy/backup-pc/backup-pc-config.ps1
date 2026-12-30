# Shared configuration and helpers for the DasCNC Backup PC scripts.
# Copy the entire deploy\backup-pc\ folder to E:\scripts\ on the Backup PC,
# edit ServerHost (and drive letters if needed), then run setup-backup-pc.ps1.

$ErrorActionPreference = 'Stop'

$PcBackup = @{
  # ── FILL THIS IN WHEN BACKUP PC IS ON THE LAN ───────────────────────────
  ServerHost       = 'SERVER_IP_HERE'          # Main Server static LAN IP (e.g. 192.168.1.10)
  ServerPort       = 5432
  Database         = 'dascnc'
  StorageShare     = '\\SERVER_IP_HERE\DasCncStorage'
  TallyShare       = ''                        # Optional: '\\SERVER_IP_HERE\TallyBackup' (leave empty to skip)

  # ── LOCAL PATHS ON THE BACKUP PC ────────────────────────────────────────
  PgBin            = 'C:\Program Files\PostgreSQL\17\bin'
  NssmExe          = 'C:\apps\tools\nssm\win64\nssm.exe'
  SevenZip         = 'C:\Program Files\7-Zip\7z.exe'
  WalDir           = 'E:\wal'
  BaseDir          = 'E:\base'
  DumpDir          = 'E:\dump'
  FilesDir         = 'E:\files'
  LogDir           = 'E:\logs'
  SecretsDir       = 'E:\.secrets'
  PgPass           = 'E:\.secrets\pgpass.conf'
  OffsitePass      = 'E:\.secrets\offsite-passphrase.txt'
  OffsiteUsbTarget = 'F:\dascnc-offsite'       # Drive letter of weekly offsite USB drive

  # ── REPLICATION & RETENTION ─────────────────────────────────────────────
  SlotName         = 'backup_slot'
  MaxRate          = '30M'                     # Throttle pg_basebackup so main server never lags
  KeepFullChains   = 2                         # Keep 2 full weekly chains (~14-21 days of PITR)
  KeepDumps        = 8                         # Keep 8 weekly logical dumps (~2 months)
  KeepOffsite      = 4                         # Keep 4 weekly encrypted archives on USB
  MinFreeDiskGB    = 100                       # Health check warning threshold on E:\
}

$env:PGPASSFILE = $PcBackup.PgPass

function Assert-BackupPcConfigured {
  if ($PcBackup.ServerHost -eq 'SERVER_IP_HERE' -or [string]::IsNullOrWhiteSpace($PcBackup.ServerHost)) {
    throw 'Set ServerHost (Main Server LAN IP) in backup-pc-config.ps1 before running.'
  }
}

New-Item -ItemType Directory -Force -Path $PcBackup.LogDir | Out-Null
$script:LogFile = Join-Path $PcBackup.LogDir ("{0}_{1}.log" -f [IO.Path]::GetFileNameWithoutExtension($MyInvocation.PSCommandPath), (Get-Date -Format 'yyyyMM'))

function Write-Log([string]$Message) {
  $line = '{0}  {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message
  Add-Content -Path $script:LogFile -Value $line
  Write-Host $line
}

function Write-BackupFailure([string]$Message) {
  Write-Log "FAILED: $Message"
  try {
    & eventcreate.exe /T ERROR /ID 901 /L APPLICATION /SO DasCncBackupPC /D ("DasCNC Backup PC failed: " + $Message) | Out-Null
  } catch { }
}

function Invoke-Native([string]$Exe, [string[]]$Arguments) {
  $prev = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  $output = & $Exe @Arguments 2>&1 | ForEach-Object { "$_" }
  $code = $LASTEXITCODE
  $ErrorActionPreference = $prev
  foreach ($line in $output) { if ($line) { Write-Log "  $line" } }
  return $code
}
