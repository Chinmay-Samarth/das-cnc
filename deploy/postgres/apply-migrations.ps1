<#
.SYNOPSIS
  Apply new files from server\migrations to the local dascnc database, then
  re-apply grants and reload the PostgREST schema cache.

.DESCRIPTION
  Applied files are tracked in public.schema_migrations so each runs once.
  After a restore from Supabase, run with -MarkAllApplied first: the cloud
  database already contains every existing migration.

  .\apply-migrations.ps1                 # apply pending
  .\apply-migrations.ps1 -MarkAllApplied # record all as applied without running
#>
param(
  [string]$Psql = 'C:\Program Files\PostgreSQL\17\bin\psql.exe',
  [string]$Database = 'dascnc',
  [string]$Owner = 'dascnc_owner',
  [string]$MigrationsDir = 'C:\apps\das-cnc\server\migrations',
  [switch]$MarkAllApplied
)

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path

if (-not $env:PGPASSWORD -and -not $env:PGPASSFILE) {
  $secure = Read-Host "Password for $Owner" -AsSecureString
  $env:PGPASSWORD = [Runtime.InteropServices.Marshal]::PtrToStringAuto(
    [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure))
}

function Invoke-Psql([string[]]$PsqlArgs) {
  & $Psql -h 127.0.0.1 -U $Owner -d $Database -v ON_ERROR_STOP=1 @PsqlArgs
  if ($LASTEXITCODE -ne 0) { throw "psql failed: $($PsqlArgs -join ' ')" }
}

Invoke-Psql @('-q', '-c', 'CREATE TABLE IF NOT EXISTS public.schema_migrations (filename text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());')

$applied = & $Psql -h 127.0.0.1 -U $Owner -d $Database -At -c 'SELECT filename FROM public.schema_migrations;'
$appliedSet = @{}
foreach ($name in $applied) { if ($name) { $appliedSet[$name.Trim()] = $true } }

$files = Get-ChildItem $MigrationsDir -Filter *.sql | Sort-Object Name
$count = 0
foreach ($file in $files) {
  if ($appliedSet.ContainsKey($file.Name)) { continue }
  if ($MarkAllApplied) {
    Write-Host "mark  $($file.Name)"
  } else {
    Write-Host "apply $($file.Name)"
    Invoke-Psql @('-q', '-f', $file.FullName)
  }
  $safe = $file.Name.Replace("'", "''")
  Invoke-Psql @('-q', '-c', "INSERT INTO public.schema_migrations (filename) VALUES ('$safe') ON CONFLICT DO NOTHING;")
  $count++
}

Invoke-Psql @('-q', '-f', (Join-Path $here 'grants.sql'))
Write-Host "Done: $count migration(s) $(if ($MarkAllApplied) { 'marked' } else { 'applied' }); grants re-applied; PostgREST schema reloaded."
