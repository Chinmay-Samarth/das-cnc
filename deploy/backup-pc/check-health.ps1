<#
.SYNOPSIS
  Daily (08:00) lightweight health check on the Backup PC (fits an old PC without Grafana/Prometheus).
  Checks:
    1. Replication slot `backup_slot` on Main Server is active and healthy.
    2. Last nightly base backup is < 26 hours old.
    3. Last nightly file pull is < 26 hours old.
    4. Last weekly logical dump is < 8 days old.
    5. Free disk space on the Backup PC's backup drive is >= MinFreeDiskGB.
#>
. (Join-Path $PSScriptRoot 'backup-pc-config.ps1')

$issues = @()
try {
  Assert-BackupPcConfigured
  Write-Log '=== daily backup health check start ==='

  # 1. Check replication slot on Main Server
  $psql = Join-Path $PcBackup.PgBin 'psql.exe'
  $prev = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  $slotRow = & $psql -h $PcBackup.ServerHost -p "$($PcBackup.ServerPort)" -U dumper -d $PcBackup.Database -At -w `
    -c "SELECT active || '|' || COALESCE(wal_status,'unknown') FROM pg_replication_slots WHERE slot_name = '$($PcBackup.SlotName)';" 2>&1
  $code = $LASTEXITCODE
  $ErrorActionPreference = $prev

  if ($code -ne 0 -or -not $slotRow) {
    $issues += "Cannot read replication slot '$($PcBackup.SlotName)' on $($PcBackup.ServerHost) (exit $code)"
  } else {
    $parts = ("$slotRow".Trim()) -split '\|'
    if ($parts[0] -ne 't') { $issues += "WAL stream slot '$($PcBackup.SlotName)' is INACTIVE (DasCncWalStream stopped?)" }
    if ($parts[1] -notin @('reserved', 'extended')) { $issues += "WAL slot status is '$($parts[1])'" }
    Write-Log "WAL slot status: active=$($parts[0]), wal_status=$($parts[1])"
  }

  # 2. Check marker file ages
  function Test-Marker([string]$File, [double]$MaxHours, [string]$Label) {
    $path = Join-Path $PcBackup.LogDir $File
    if (-not (Test-Path $path)) { return "$Label has never succeeded ($File missing)" }
    $ts = [DateTimeOffset]::Parse((Get-Content $path -Raw).Trim())
    $ageHrs = ([DateTimeOffset]::Now - $ts).TotalHours
    Write-Log ("{0}: {1:N1} hours ago" -f $Label, $ageHrs)
    if ($ageHrs -gt $MaxHours) { return "$Label is stale ($([math]::Round($ageHrs,1))h > ${MaxHours}h)" }
    return $null
  }

  foreach ($check in @(
    @{ File = 'last-base-success.txt';  Max = 26;  Label = 'Nightly base backup' },
    @{ File = 'last-files-success.txt'; Max = 26;  Label = 'Nightly file pull' },
    @{ File = 'last-dump-success.txt';  Max = 192; Label = 'Weekly logical dump' }
  )) {
    $err = Test-Marker $check.File $check.Max $check.Label
    if ($err) { $issues += $err }
  }

  # 3. Check free disk space on Backup PC drive
  $driveLetter = (Split-Path $PcBackup.BaseDir -Qualifier).TrimEnd(':')
  $vol = Get-PSDrive -Name $driveLetter -ErrorAction SilentlyContinue
  if ($vol) {
    $freeGb = [math]::Round($vol.Free / 1GB, 1)
    Write-Log "Free space on ${driveLetter}:\ = $freeGb GB"
    if ($freeGb -lt $PcBackup.MinFreeDiskGB) {
      $issues += "Low disk space on ${driveLetter}:\ ($freeGb GB free < $($PcBackup.MinFreeDiskGB) GB)"
    }
  }

  if ($issues.Count -gt 0) {
    throw ($issues -join '; ')
  }

  Write-Log '=== daily backup health check PASSED ==='
} catch {
  Write-BackupFailure "health check: $($_.Exception.Message)"
  exit 1
}
