# Shared settings for the DasCNC backup scripts (dot-sourced, not run directly).

$ErrorActionPreference = 'Stop'

$Backup = @{
  PgBin        = 'C:\Program Files\PostgreSQL\17\bin'
  Database     = 'dascnc'
  Root         = 'C:\apps\backups'
  DailyDir     = 'C:\apps\backups\db\daily'
  WeeklyDir    = 'C:\apps\backups\db\weekly'
  BaseDir      = 'C:\apps\backups\basebackup'
  WalDir       = 'C:\apps\backups\wal'
  StorageSrc   = 'C:\apps\das-cnc-data\storage'
  StorageDst   = 'C:\apps\backups\storage'
  LogDir       = 'C:\apps\logs\backup'
  PgPass       = 'C:\apps\backups\.secrets\pgpass.conf'
  OffsitePass  = 'C:\apps\backups\.secrets\offsite-passphrase.txt'
  SevenZip     = 'C:\Program Files\7-Zip\7z.exe'
  KeepDaily    = 14
  KeepWeekly   = 8
  KeepBase     = 3
  KeepOffsite  = 4
}

$env:PGPASSFILE = $Backup.PgPass
New-Item -ItemType Directory -Force -Path $Backup.LogDir | Out-Null
$script:LogFile = Join-Path $Backup.LogDir ("{0}_{1}.log" -f [IO.Path]::GetFileNameWithoutExtension($MyInvocation.PSCommandPath), (Get-Date -Format 'yyyyMM'))

function Write-Log([string]$Message) {
  $line = '{0}  {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message
  Add-Content -Path $script:LogFile -Value $line
  Write-Host $line
}

# Failures go to the Windows Application event log (source DasCncBackup) so they are visible in Event Viewer
function Write-BackupFailure([string]$Message) {
  Write-Log "FAILED: $Message"
  & eventcreate.exe /T ERROR /ID 900 /L APPLICATION /SO DasCncBackup /D ("DasCNC backup failed: " + $Message) | Out-Null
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

function Remove-OldItems([string]$Dir, [string]$Filter, [int]$Keep) {
  Get-ChildItem -Path $Dir -Filter $Filter -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending |
    Select-Object -Skip $Keep |
    ForEach-Object {
      Write-Log "Removing old backup $($_.FullName)"
      Remove-Item -LiteralPath $_.FullName -Recurse -Force
    }
}

# Optional Prometheus/Grafana metric hook (no-op if monitoring is not installed)
function Write-BackupMetric([string]$Job) {
  $marker = Join-Path (Split-Path -Parent $PSScriptRoot) 'monitoring\mark-backup-metric.ps1'
  if (Test-Path $marker) {
    try { & $marker -Job $Job } catch { Write-Log "Metric write skipped ($Job): $($_.Exception.Message)" }
  }
}
