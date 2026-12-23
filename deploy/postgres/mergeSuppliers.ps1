<#
.SYNOPSIS
  Merge duplicate suppliers on the server (wraps mergeSupplier.sql).

.DESCRIPTION
  Dry-runs every pair, shows what would change, asks for confirmation, then merges.
  If any dry run fails, nothing is merged. Each pair is "keep" <- "merge"; a value
  can be the exact supplier name or its id.

  Edit $Pairs below, or pass pairs on the command line:
    .\mergeSuppliers.ps1
    .\mergeSuppliers.ps1 -Keep "Foo Co" -Merge "FOO CO"
    .\mergeSuppliers.ps1 -Yes          # skip the confirmation prompt
#>
param(
  [string]$Keep,
  [string]$Merge,
  [switch]$Yes,
  [string]$Psql = 'C:\Program Files\PostgreSQL\17\bin\psql.exe',
  [string]$Database = 'dascnc',
  [string]$User = 'dascnc_owner'
)

$Pairs = @(
  @{ Keep = 'AGN ELECTRO COATS';         Merge = 'AGN ELECTROCOATS Invoice No' },
  @{ Keep = 'Balambiga Metal Finishers'; Merge = 'BALAMBIGA METAL FINISHERS' }
)
if ($Keep -or $Merge) {
  if (-not ($Keep -and $Merge)) { throw 'Pass both -Keep and -Merge.' }
  $Pairs = @(@{ Keep = $Keep; Merge = $Merge })
}

$ErrorActionPreference = 'Stop'
$sql = Join-Path $PSScriptRoot '..\..\server\scripts\mergeSupplier.sql'
if (-not (Test-Path $sql)) { throw "Not found: $sql" }
if (-not (Test-Path $Psql)) { throw "Not found: $Psql (pass -Psql)" }

function Invoke-Merge([hashtable]$Pair, [bool]$Apply) {
  $psqlArgs = @('-h', '127.0.0.1', '-U', $User, '-d', $Database, '-q',
    '-v', "keep=$($Pair.Keep)", '-v', "merge=$($Pair.Merge)")
  if ($Apply) { $psqlArgs += @('-v', 'apply=1') }
  $psqlArgs += @('-f', $sql)
  # psql prints NOTICE lines on stderr; Windows PowerShell would treat that as a terminating error
  $prev = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  & $Psql @psqlArgs 2>&1 | ForEach-Object { "  $_" -replace '^(\s*)psql:.*?:\d+: (NOTICE|ERROR|WARNING):\s+', '$1$2: ' } | Write-Host
  $code = $LASTEXITCODE
  $ErrorActionPreference = $prev
  return ($code -eq 0)
}

if (-not $env:PGPASSWORD) {
  $secure = Read-Host "Password for $User" -AsSecureString
  $env:PGPASSWORD = [Runtime.InteropServices.Marshal]::PtrToStringAuto(
    [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure))
  $clearPassword = $true
}

try {
  Write-Host "`n=== Dry run (nothing changes) ===" -ForegroundColor Cyan
  $failed = 0
  foreach ($p in $Pairs) {
    Write-Host "`n[$($p.Merge)]  ->  [$($p.Keep)]" -ForegroundColor Yellow
    if (-not (Invoke-Merge $p $false)) { $failed++ }
  }
  if ($failed) {
    Write-Host "`n$failed dry run(s) failed. Nothing was merged; fix the names above and run again." -ForegroundColor Red
    exit 1
  }

  if (-not $Yes) {
    $answer = Read-Host "`nMerge all $($Pairs.Count) pair(s) for real? Type yes to continue"
    if ($answer -ne 'yes') { Write-Host 'Cancelled. Nothing was merged.'; exit 0 }
  }

  Write-Host "`n=== Merging ===" -ForegroundColor Cyan
  foreach ($p in $Pairs) {
    Write-Host "`n[$($p.Merge)]  ->  [$($p.Keep)]" -ForegroundColor Yellow
    if (-not (Invoke-Merge $p $true)) {
      Write-Host 'This pair failed and was rolled back; stopping here.' -ForegroundColor Red
      exit 1
    }
  }
  Write-Host "`nAll merges done." -ForegroundColor Green
} finally {
  if ($clearPassword) { $env:PGPASSWORD = $null }
}
