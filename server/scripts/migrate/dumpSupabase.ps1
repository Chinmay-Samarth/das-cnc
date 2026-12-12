<#
.SYNOPSIS
  Dump the Supabase "public" schema (tables, views, functions, data) to a custom-format file.

.DESCRIPTION
  Uses the Supabase *session pooler* connection string
  (Dashboard > Connect > Session pooler), e.g.
    postgresql://postgres.nkfndshjskazetbigluy:<db-password>@aws-0-ap-northeast-1.pooler.supabase.com:5432/postgres
  Pass it with -SourceUrl, set $env:SUPABASE_DB_URL, or paste it when prompted.

  pg_dump must be the same major version as Supabase or newer; the script checks
  this before dumping.

  .\dumpSupabase.ps1
  .\dumpSupabase.ps1 -OutDir D:\dumps
#>
param(
  [string]$SourceUrl = $env:SUPABASE_DB_URL,
  [string]$PgBin = 'C:\Program Files\PostgreSQL\16\bin',
  [string]$OutDir = 'C:\apps\backups\migration'
)

$ErrorActionPreference = 'Stop'
$pgDump = Join-Path $PgBin 'pg_dump.exe'
$psql = Join-Path $PgBin 'psql.exe'
foreach ($exe in @($pgDump, $psql)) {
  if (-not (Test-Path $exe)) { throw "Not found: $exe (pass -PgBin)" }
}

if (-not $SourceUrl) {
  $secure = Read-Host 'Supabase session pooler connection string' -AsSecureString
  $SourceUrl = [Runtime.InteropServices.Marshal]::PtrToStringAuto(
    [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure))
}
if ($SourceUrl -notmatch '^postgres(ql)?://') { throw 'Connection string must start with postgresql://' }
if ($SourceUrl -notmatch 'sslmode=') {
  $SourceUrl += $(if ($SourceUrl.Contains('?')) { '&' } else { '?' }) + 'sslmode=require'
}

$sourceVersion = (& $psql $SourceUrl -At -c 'SHOW server_version_num;')
if ($LASTEXITCODE -ne 0 -or -not $sourceVersion) { throw 'Could not connect to Supabase. Check the connection string and password.' }
$sourceMajor = [int][math]::Floor([int]$sourceVersion.Trim() / 10000)
$localMajor = [int]((& $pgDump --version) -replace '^\D*(\d+).*$', '$1')
Write-Host "Supabase PostgreSQL $sourceMajor, local pg_dump $localMajor"
if ($localMajor -lt $sourceMajor) {
  throw "pg_dump $localMajor cannot dump a PostgreSQL $sourceMajor server. Install PostgreSQL $sourceMajor on this server and pass -PgBin 'C:\Program Files\PostgreSQL\$sourceMajor\bin'."
}

# Extensions beyond the ones db-setup.sql installs must be created before restore
$supabaseInternal = @('plpgsql', 'pgcrypto', 'uuid-ossp', 'pg_graphql', 'pg_stat_statements', 'supabase_vault', 'pgsodium', 'pgjwt', 'pg_net', 'pgaudit')
$extensions = & $psql $SourceUrl -At -c 'SELECT extname FROM pg_extension ORDER BY 1;'
$extra = @($extensions | Where-Object { $_ -and ($supabaseInternal -notcontains $_.Trim()) } | ForEach-Object { $_.Trim() })
if ($extra.Count) {
  Write-Warning "Supabase has extra extensions enabled: $($extra -join ', '). Pass them to restoreLocal.ps1 with -Extensions $($extra -join ',')"
}

New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$stamp = Get-Date -Format 'yyyyMMdd_HHmmss'
$outFile = Join-Path $OutDir "supabase_public_$stamp.dump"

Write-Host "Dumping to $outFile ..."
& $pgDump $SourceUrl `
  --format=custom `
  --schema=public `
  --no-owner `
  --no-privileges `
  --no-publications `
  --no-subscriptions `
  --file=$outFile
if ($LASTEXITCODE -ne 0) { throw 'pg_dump failed' }

$rowCounts = Join-Path $OutDir "supabase_rowcounts_$stamp.txt"
& $psql $SourceUrl -At -F "`t" -c @"
SELECT c.relname, (xpath('/row/n/text()', query_to_xml(format('SELECT count(*) AS n FROM public.%I', c.relname), false, true, '')))[1]::text
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relkind IN ('r','p')
ORDER BY 1;
"@ | Set-Content -Encoding utf8 $rowCounts

$size = '{0:N1} MB' -f ((Get-Item $outFile).Length / 1MB)
Write-Host "Done: $outFile ($size)"
Write-Host "Exact row counts at dump time: $rowCounts"
Write-Host "Next: .\restoreLocal.ps1 -DumpFile '$outFile'"
