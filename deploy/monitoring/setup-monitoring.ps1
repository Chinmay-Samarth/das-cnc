<#
.SYNOPSIS
  Install and auto-provision the DasCNC Grafana + Prometheus monitoring stack on the Main Server.

.DESCRIPTION
  Runs in an elevated PowerShell on the Main Server.
  Expected downloaded binaries under C:\apps\tools\monitoring\ (or pass custom paths):
    - C:\apps\tools\monitoring\postgres_exporter\postgres_exporter.exe
    - C:\apps\tools\monitoring\windows_exporter\windows_exporter.exe
    - C:\apps\tools\monitoring\prometheus\prometheus.exe
    - C:\Program Files\GrafanaLabs\grafana\  (Grafana Windows MSI installer)
    - C:\apps\tools\nssm\win64\nssm.exe

  What this script does:
    1. Creates least-privilege Postgres role `grafana_ro` (with random password).
    2. Copies prometheus.yml and sets up C:\apps\monitoring\metrics.
    3. Installs below-normal-priority NSSM services:
         - DasCncPgExporter   (127.0.0.1:9187)
         - DasCncWinExporter  (127.0.0.1:9182, with textfile collector)
         - DasCncPrometheus   (127.0.0.1:9090, 30-day retention)
    4. Auto-provisions Grafana datasources (Prometheus + PostgreSQL dascnc) and
       the pre-built DasCNC dashboard JSON, then restarts Grafana.
    5. Allows port 3000 in Windows Firewall ONLY from -LanSubnet (default 192.168.1.0/24).

.EXAMPLE
  .\setup-monitoring.ps1 -LanSubnet '192.168.1.0/24'
#>
param(
  [string]$LanSubnet = '192.168.1.0/24',
  [string]$PgBin = 'C:\Program Files\PostgreSQL\17\bin',
  [string]$NssmExe = 'C:\apps\tools\nssm\win64\nssm.exe',
  [string]$ToolsRoot = 'C:\apps\tools\monitoring',
  [string]$GrafanaRoot = 'C:\Program Files\GrafanaLabs\grafana',
  [string]$MonitorRoot = 'C:\apps\monitoring',
  [string]$Retention = '30d'
)

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw 'Run setup-monitoring.ps1 in an elevated (Administrator) PowerShell.'
}

$pgExporter  = Join-Path $ToolsRoot 'postgres_exporter\postgres_exporter.exe'
$winExporter = Join-Path $ToolsRoot 'windows_exporter\windows_exporter.exe'
$prometheus  = Join-Path $ToolsRoot 'prometheus\prometheus.exe'
$psql        = Join-Path $PgBin 'psql.exe'

$missing = @()
foreach ($p in $NssmExe, $psql, $pgExporter, $winExporter, $prometheus, $GrafanaRoot) {
  if (-not (Test-Path $p)) { $missing += $p }
}
if ($missing.Count -gt 0) {
  Write-Host 'Missing required tools/installations:' -ForegroundColor Red
  $missing | ForEach-Object { Write-Host "  - $_" -ForegroundColor Red }
  throw 'Download/install the missing items above, then re-run setup-monitoring.ps1.'
}

# 1. Create directories
$metricsDir = Join-Path $MonitorRoot 'metrics'
$promData   = Join-Path $MonitorRoot 'prometheus-data'
$logDir     = Join-Path $MonitorRoot 'logs'
$dashDir    = Join-Path $MonitorRoot 'dashboards'
foreach ($d in $MonitorRoot, $metricsDir, $promData, $logDir, $dashDir) {
  New-Item -ItemType Directory -Force -Path $d | Out-Null
}

# 2. Create/update grafana_ro role in PostgreSQL
if (-not $env:PGPASSWORD -and -not $env:PGPASSFILE) {
  $sec = Read-Host 'Password for postgres superuser' -AsSecureString
  $env:PGPASSWORD = [Runtime.InteropServices.Marshal]::PtrToStringAuto(
    [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec))
}

$bytes = New-Object byte[] 24
[Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
$grafanaPw = ([Convert]::ToBase64String($bytes) -replace '[+/=:@?&#%]', '')

& $psql -h 127.0.0.1 -U postgres -d dascnc -v ON_ERROR_STOP=1 -v "grafana_pw='$grafanaPw'" -f (Join-Path $here 'grafana-ro.sql')
if ($LASTEXITCODE -ne 0) { throw 'Failed to run grafana-ro.sql' }
Write-Host 'Configured PostgreSQL role: grafana_ro'

# 3. Copy Prometheus config & Dashboard JSON
$promCfg = Join-Path $MonitorRoot 'prometheus.yml'
Copy-Item (Join-Path $here 'prometheus.yml') $promCfg -Force
Copy-Item (Join-Path $here 'dascnc-dashboard.json') (Join-Path $dashDir 'dascnc-dashboard.json') -Force

# Helper to install/replace an NSSM service at below-normal priority
function Install-MonitorService([string]$Name, [string]$Exe, [string]$Arguments, [string]$WorkDir, [string[]]$EnvExtra = @()) {
  $svc = Get-Service -Name $Name -ErrorAction SilentlyContinue
  if ($svc) {
    Stop-Service $Name -Force -ErrorAction SilentlyContinue
    & $NssmExe remove $Name confirm | Out-Null
  }
  & $NssmExe install $Name $Exe | Out-Null
  & $NssmExe set $Name AppParameters $Arguments | Out-Null
  & $NssmExe set $Name AppDirectory $WorkDir | Out-Null
  & $NssmExe set $Name AppStdout (Join-Path $logDir "$Name-stdout.log") | Out-Null
  & $NssmExe set $Name AppStderr (Join-Path $logDir "$Name-stderr.log") | Out-Null
  & $NssmExe set $Name AppRotateFiles 1 | Out-Null
  & $NssmExe set $Name AppRotateBytes 10485760 | Out-Null
  & $NssmExe set $Name AppPriority BELOW_NORMAL_PRIORITY_CLASS | Out-Null
  & $NssmExe set $Name Start SERVICE_AUTO_START | Out-Null
  & $NssmExe set $Name AppExit Default Restart | Out-Null
  & $NssmExe set $Name AppRestartDelay 10000 | Out-Null
  if ($EnvExtra.Count -gt 0) {
    & $NssmExe set $Name AppEnvironmentExtra @EnvExtra | Out-Null
  }
  Start-Service $Name
  Write-Host "Installed & started service: $Name"
}

# 4. Install exporters & Prometheus (all bound to 127.0.0.1 only)
$dsn = "DATA_SOURCE_NAME=postgresql://grafana_ro:${grafanaPw}@127.0.0.1:5432/dascnc?sslmode=disable"
Install-MonitorService `
  -Name 'DasCncPgExporter' `
  -Exe $pgExporter `
  -Arguments '--web.listen-address=127.0.0.1:9187' `
  -WorkDir (Split-Path $pgExporter -Parent) `
  -EnvExtra @($dsn)

Install-MonitorService `
  -Name 'DasCncWinExporter' `
  -Exe $winExporter `
  -Arguments "--web.listen-address=127.0.0.1:9182 --collectors.enabled=cpu,logical_disk,memory,os,service,textfile --collector.textfile.directories=$metricsDir" `
  -WorkDir (Split-Path $winExporter -Parent)

Install-MonitorService `
  -Name 'DasCncPrometheus' `
  -Exe $prometheus `
  -Arguments "--config.file=$promCfg --storage.tsdb.path=$promData --storage.tsdb.retention.time=$Retention --web.listen-address=127.0.0.1:9090" `
  -WorkDir (Split-Path $prometheus -Parent)

# 5. Auto-provision Grafana datasources & dashboard
$provDs   = Join-Path $GrafanaRoot 'conf\provisioning\datasources'
$provDash = Join-Path $GrafanaRoot 'conf\provisioning\dashboards'
New-Item -ItemType Directory -Force -Path $provDs, $provDash | Out-Null

$dsYaml = @"
apiVersion: 1
datasources:
  - name: Prometheus
    type: prometheus
    uid: dascnc-prom
    access: proxy
    url: http://127.0.0.1:9090
    isDefault: true
    editable: false

  - name: PostgreSQL (dascnc)
    type: grafana-postgresql-datasource
    uid: dascnc-pg
    access: proxy
    url: 127.0.0.1:5432
    user: grafana_ro
    secureJsonData:
      password: "$grafanaPw"
    jsonData:
      database: dascnc
      sslmode: disable
      postgresVersion: 1700
      timescaledb: false
    editable: false
"@
$dsPath = Join-Path $provDs 'dascnc.yaml'
Set-Content -Path $dsPath -Value $dsYaml -Encoding utf8
icacls $dsPath /inheritance:r /grant:r 'SYSTEM:F' 'Administrators:F' 'NT SERVICE\Grafana:R' | Out-Null

$dashYaml = @"
apiVersion: 1
providers:
  - name: DasCNC
    orgId: 1
    folder: DasCNC
    type: file
    disableDeletion: false
    updateIntervalSeconds: 30
    options:
      path: $($dashDir.Replace('\', '/'))
"@
Set-Content -Path (Join-Path $provDash 'dascnc.yaml') -Value $dashYaml -Encoding utf8

$grafanaSvc = Get-Service -Name 'Grafana' -ErrorAction SilentlyContinue
if ($grafanaSvc) {
  Restart-Service 'Grafana'
  Write-Host 'Restarted Grafana service with auto-provisioned datasources and dashboard.'
} else {
  Write-Host 'Grafana Windows service not found by name "Grafana"; restart Grafana manually to load provisioned files.' -ForegroundColor Yellow
}

# 6. Firewall: allow port 3000 ONLY from LAN subnet (never expose 9090/9182/9187)
Get-NetFirewallRule -DisplayName 'DasCNC Allow Grafana 3000 (LAN)' -ErrorAction SilentlyContinue | Remove-NetFirewallRule
New-NetFirewallRule `
  -DisplayName 'DasCNC Allow Grafana 3000 (LAN)' `
  -Direction Inbound -Protocol TCP -LocalPort 3000 `
  -RemoteAddress $LanSubnet -Action Allow -Profile Any | Out-Null
Write-Host "Windows Firewall: TCP 3000 allowed ONLY from $LanSubnet."

Write-Host ''
Write-Host '=== Grafana Monitoring Ready ===' -ForegroundColor Green
Write-Host 'Open: http://localhost:3000  (or http://<SERVER_IP>:3000 from office LAN)' -ForegroundColor Green
Write-Host 'Default login: admin / admin (change immediately on first login!)' -ForegroundColor Yellow
Write-Host 'Dashboard: Dashboards -> DasCNC -> DasCNC ERP — Server, PostgreSQL & Backups' -ForegroundColor Green
