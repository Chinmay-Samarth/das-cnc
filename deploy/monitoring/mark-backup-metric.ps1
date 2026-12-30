<#
.SYNOPSIS
  Writes a Prometheus textfile metric recording the last successful run time of a backup job.
  Safe to call from backup scripts; uses atomic temp-file rename so windows_exporter never reads partial data.

.EXAMPLE
  .\mark-backup-metric.ps1 -Job nightly
  .\mark-backup-metric.ps1 -Job weekly_base
#>
param(
  [Parameter(Mandatory = $true)][string]$Job,
  [string]$MetricsDir = 'C:\apps\monitoring\metrics'
)

$ErrorActionPreference = 'Stop'
if (-not (Test-Path $MetricsDir)) {
  New-Item -ItemType Directory -Force -Path $MetricsDir | Out-Null
}

$safeJob = ($Job -replace '[^a-zA-Z0-9_]', '_')
$now = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
$content = @(
  "# HELP dascnc_backup_last_success_seconds Unix timestamp of the last successful DasCNC backup job."
  "# TYPE dascnc_backup_last_success_seconds gauge"
  "dascnc_backup_last_success_seconds{job_name=`"$safeJob`"} $now"
) -join "`n"
$content += "`n"

$tmp = Join-Path $MetricsDir "$safeJob.prom.tmp"
$dst = Join-Path $MetricsDir "$safeJob.prom"
[IO.File]::WriteAllText($tmp, $content, (New-Object System.Text.UTF8Encoding($false)))
Move-Item -LiteralPath $tmp -Destination $dst -Force
