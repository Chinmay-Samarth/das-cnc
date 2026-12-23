<#
.SYNOPSIS
  Pull-based auto deploy. The "DasCNC\Auto deploy" scheduled task runs this every
  few minutes; when the checked-out branch has new commits on origin it deploys them.

.DESCRIPTION
  das-cnc (C:\apps\das-cnc):
    - package.json / package-lock.json changed  -> stop API, npm ci, build, start API
    - client/ changed                           -> npm run build (+ copy web.config)
    - server/migrations/*.sql added             -> apply-migrations.ps1, restart PostgREST
    - server/ changed                           -> restart API
    Then waits for /health. If the API stays unhealthy the previous commit is
    restored and the bad commit is skipped until a newer one is pushed.
    Database migrations are not rolled back.

  InvoiceOCR (folder from the NSSM service, if it is a git checkout):
    - requirements.txt changed -> pip install -r requirements.txt
    - any change               -> restart the OCR service, wait for /health

  Settings come from C:\apps\tools\auto-deploy.json (written by register-auto-deploy.ps1).
  Logs: C:\apps\logs\deploy\auto-deploy_<yyyyMM>.log. Failures also go to
  Event Viewer > Application, source DasCncDeploy.

  Deploy now without waiting (also redeploys when nothing changed):
    powershell -ExecutionPolicy Bypass -File C:\apps\das-cnc\deploy\auto-deploy\auto-deploy.ps1 -Force
#>
param(
  [string]$ConfigFile = 'C:\apps\tools\auto-deploy.json',
  [switch]$Force
)

$ErrorActionPreference = 'Stop'
# Never wait on a credential prompt in an unattended task
$env:GIT_TERMINAL_PROMPT = '0'
$env:GCM_INTERACTIVE = 'never'

$cfg = [ordered]@{
  AppDir           = 'C:\apps\das-cnc'
  ApiService       = 'DasCncApi'
  ApiHealthUrl     = 'http://127.0.0.1:3001/health'
  PostgrestService = 'DasCncPostgrest'
  WebConfig        = 'C:\apps\tools\web.config'
  PgPassFile       = 'C:\apps\backups\.secrets\pgpass.conf'
  OcrDir           = ''
  OcrService       = 'InvoiceOCR'
  OcrPython        = ''
  OcrHealthUrl     = 'http://127.0.0.1:8000/health'
  LogDir           = 'C:\apps\logs\deploy'
}
if (Test-Path $ConfigFile) {
  $json = Get-Content $ConfigFile -Raw | ConvertFrom-Json
  foreach ($p in $json.PSObject.Properties) { $cfg[$p.Name] = $p.Value }
}

New-Item -ItemType Directory -Force -Path $cfg.LogDir | Out-Null
$LogFile = Join-Path $cfg.LogDir ("auto-deploy_{0}.log" -f (Get-Date -Format 'yyyyMM'))

function Write-Log([string]$Message) {
  $line = '{0}  {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message
  Add-Content -Path $LogFile -Value $line
  Write-Host $line
}

function Write-Failure([string]$Message) {
  Write-Log "FAILED: $Message"
  & eventcreate.exe /T ERROR /ID 910 /L APPLICATION /SO DasCncDeploy /D ("DasCNC deploy failed: " + $Message) | Out-Null
}

# Native tools write progress to stderr; Windows PowerShell would treat that as a terminating error
function Invoke-Native([string]$Exe, [string[]]$Arguments, [string]$Dir, [switch]$Capture) {
  Push-Location $Dir
  $prev = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $output = & $Exe @Arguments 2>&1 | ForEach-Object { "$_" }
    $code = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $prev
    Pop-Location
  }
  if ($code -ne 0) {
    foreach ($line in $output) { if ($line) { Write-Log "  $line" } }
    throw "$(Split-Path $Exe -Leaf) $($Arguments -join ' ') exited with $code"
  }
  if ($Capture) { return (($output | Where-Object { $_ }) -join "`n").Trim() }
  foreach ($line in $output) { if ($line) { Write-Log "  $line" } }
}

function Wait-Healthy([string]$Url, [int]$Seconds) {
  $deadline = (Get-Date).AddSeconds($Seconds)
  do {
    try {
      $r = Invoke-WebRequest -Uri $Url -UseBasicParsing -TimeoutSec 10
      if ($r.StatusCode -eq 200) { return $true }
    } catch { }
    Start-Sleep -Seconds 3
  } while ((Get-Date) -lt $deadline)
  return $false
}

function Get-RepoState([string]$Dir) {
  Invoke-Native $git @('fetch', '--quiet', 'origin') $Dir
  $branch = Invoke-Native $git @('rev-parse', '--abbrev-ref', 'HEAD') $Dir -Capture
  [pscustomobject]@{
    Branch = $branch
    Head   = Invoke-Native $git @('rev-parse', 'HEAD') $Dir -Capture
    Remote = Invoke-Native $git @('rev-parse', "origin/$branch") $Dir -Capture
  }
}

function Get-ChangedFiles([string]$Dir, [string]$From, [string]$To) {
  $out = Invoke-Native $git @('diff', '--name-only', $From, $To) $Dir -Capture
  @($out -split "`n" | Where-Object { $_ })
}

function Test-Skipped([string]$Name, [string]$Commit) {
  $file = Join-Path $cfg.LogDir "$Name-failed-commit.txt"
  (-not $Force) -and (Test-Path $file) -and ((Get-Content $file -Raw).Trim() -eq $Commit)
}

function Set-AppCommit([string]$Commit, [string[]]$Changed, [bool]$All) {
  $dir = $cfg.AppDir
  $deps = $All -or [bool]($Changed | Where-Object { $_ -match '(^|/)package(-lock)?\.json$' })
  $client = $All -or [bool]($Changed | Where-Object { $_ -like 'client/*' })
  $server = $All -or [bool]($Changed | Where-Object { $_ -like 'server/*' })
  $migrations = $All -or [bool]($Changed | Where-Object { $_ -like 'server/migrations/*.sql' })

  # npm ci cannot replace native modules that the running API has loaded
  if ($deps) { Stop-Service $cfg.ApiService -Force -ErrorAction SilentlyContinue }
  Invoke-Native $git @('reset', '--hard', $Commit) $dir
  if ($deps) {
    Write-Log 'npm ci ...'
    Invoke-Native $npm @('ci', '--no-audit', '--no-fund') $dir
  }
  if ($deps -or $client) {
    Write-Log 'npm run build ...'
    Invoke-Native $npm @('run', 'build') $dir
    if (Test-Path $cfg.WebConfig) {
      Copy-Item $cfg.WebConfig (Join-Path $dir 'client\dist\web.config') -Force
    }
  }
  if ($migrations) {
    Write-Log 'Applying migrations ...'
    $env:PGPASSFILE = $cfg.PgPassFile
    Invoke-Native 'powershell.exe' @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', (Join-Path $dir 'deploy\postgres\apply-migrations.ps1')) $dir
    Restart-Service $cfg.PostgrestService -Force
  }
  if ($deps -or $server) {
    Write-Log "Restarting $($cfg.ApiService) ..."
    Restart-Service $cfg.ApiService -Force
  } elseif ((Get-Service $cfg.ApiService).Status -ne 'Running') {
    Start-Service $cfg.ApiService
  }
}

function Deploy-App {
  $dir = $cfg.AppDir
  $s = Get-RepoState $dir
  if ($s.Head -eq $s.Remote -and -not $Force) { return }
  if (Test-Skipped 'das-cnc' $s.Remote) { return }

  $changed = Get-ChangedFiles $dir $s.Head $s.Remote
  Write-Log "das-cnc: deploying $($s.Branch) $($s.Head.Substring(0,7)) -> $($s.Remote.Substring(0,7)) ($($changed.Count) files)"
  try {
    Set-AppCommit $s.Remote $changed $Force.IsPresent
    if (-not (Wait-Healthy $cfg.ApiHealthUrl 120)) { throw "API not healthy at $($cfg.ApiHealthUrl)" }
    Write-Log 'das-cnc: deploy OK'
    Set-Content (Join-Path $cfg.LogDir 'das-cnc-last-success.txt') "$(Get-Date -Format s) $($s.Remote)"
    Remove-Item (Join-Path $cfg.LogDir 'das-cnc-failed-commit.txt') -ErrorAction SilentlyContinue
  } catch {
    Write-Failure "das-cnc $($s.Remote.Substring(0,7)): $($_.Exception.Message). Rolling back to $($s.Head.Substring(0,7))."
    Set-Content (Join-Path $cfg.LogDir 'das-cnc-failed-commit.txt') $s.Remote
    try {
      Set-AppCommit $s.Head $changed $Force.IsPresent
      if (Wait-Healthy $cfg.ApiHealthUrl 120) { Write-Log 'das-cnc: rollback OK' }
      else { Write-Failure 'das-cnc: API still unhealthy after rollback' }
    } catch {
      Write-Failure "das-cnc rollback failed: $($_.Exception.Message)"
    }
  }
}

function Set-OcrCommit([string]$Commit, [string[]]$Changed, [bool]$All) {
  $dir = $cfg.OcrDir
  Invoke-Native $git @('reset', '--hard', $Commit) $dir
  if (($All -or ($Changed -contains 'requirements.txt')) -and $cfg.OcrPython -and (Test-Path $cfg.OcrPython)) {
    Write-Log 'pip install -r requirements.txt ...'
    Invoke-Native $cfg.OcrPython @('-m', 'pip', 'install', '-r', 'requirements.txt', '--disable-pip-version-check') $dir
  }
  Write-Log "Restarting $($cfg.OcrService) ..."
  Restart-Service $cfg.OcrService -Force
}

function Deploy-Ocr {
  $dir = $cfg.OcrDir
  if (-not $dir -or -not (Test-Path (Join-Path $dir '.git'))) { return }
  $s = Get-RepoState $dir
  if ($s.Head -eq $s.Remote -and -not $Force) { return }
  if (Test-Skipped 'ocr' $s.Remote) { return }

  $changed = Get-ChangedFiles $dir $s.Head $s.Remote
  Write-Log "ocr: deploying $($s.Branch) $($s.Head.Substring(0,7)) -> $($s.Remote.Substring(0,7)) ($($changed.Count) files)"
  try {
    Set-OcrCommit $s.Remote $changed $Force.IsPresent
    # OCR models take a while to load
    if (-not (Wait-Healthy $cfg.OcrHealthUrl 300)) { throw "OCR not healthy at $($cfg.OcrHealthUrl)" }
    Write-Log 'ocr: deploy OK'
    Remove-Item (Join-Path $cfg.LogDir 'ocr-failed-commit.txt') -ErrorAction SilentlyContinue
  } catch {
    Write-Failure "ocr $($s.Remote.Substring(0,7)): $($_.Exception.Message). Rolling back to $($s.Head.Substring(0,7))."
    Set-Content (Join-Path $cfg.LogDir 'ocr-failed-commit.txt') $s.Remote
    try {
      Set-OcrCommit $s.Head $changed $Force.IsPresent
      if (Wait-Healthy $cfg.OcrHealthUrl 300) { Write-Log 'ocr: rollback OK' }
      else { Write-Failure 'ocr: still unhealthy after rollback' }
    } catch {
      Write-Failure "ocr rollback failed: $($_.Exception.Message)"
    }
  }
}

# One run at a time; a deploy (npm ci + build) can outlast the task interval
$mutex = New-Object Threading.Mutex($false, 'Global\DasCncAutoDeploy')
if (-not $mutex.WaitOne(0)) { exit 0 }
try {
  $git = (Get-Command git.exe -ErrorAction SilentlyContinue).Source
  if (-not $git) { $git = 'C:\Program Files\Git\cmd\git.exe' }
  $npm = (Get-Command npm.cmd -ErrorAction SilentlyContinue).Source
  if (-not $npm) { $npm = 'C:\Program Files\nodejs\npm.cmd' }

  foreach ($step in @('Deploy-App', 'Deploy-Ocr')) {
    try { & $step } catch { Write-Failure "$step : $($_.Exception.Message)" }
  }
} finally {
  $mutex.ReleaseMutex()
  $mutex.Dispose()
}
