<#
.SYNOPSIS
  Restore a dumpSupabase.ps1 file into the local PostgreSQL as dascnc_owner.

.DESCRIPTION
  1. (Re)creates the target database owned by dascnc_owner and runs db-setup.sql
     (extensions schema, default privileges).
  2. Restores the dump, skipping Supabase-only items: RLS policies and
     ENABLE ROW LEVEL SECURITY (they reference auth.* which does not exist here),
     grants to anon/authenticated/service_role, and the public schema itself.
  3. Applies grants.sql, marks every server\migrations file as applied, runs ANALYZE
     and reloads the PostgREST schema cache.

  .\restoreLocal.ps1 -DumpFile <file>             # first restore (rehearsal)
  .\restoreLocal.ps1 -DumpFile <file> -Recreate   # every later run, incl. cutover
  Production stays on Supabase until DB_MODE=local, so rehearsals can use "dascnc"
  itself; -Database is only for restoring a copy elsewhere.

  Asks for the postgres and dascnc_owner passwords (never stored).
#>
param(
  [Parameter(Mandatory = $true)][string]$DumpFile,
  [string]$Database = 'dascnc',
  [string]$PgBin = 'C:\Program Files\PostgreSQL\17\bin',
  [string]$DeployDir = 'C:\apps\das-cnc\deploy\postgres',
  [string]$MigrationsDir = 'C:\apps\das-cnc\server\migrations',
  [string[]]$Extensions = @(),
  [switch]$Recreate,
  [switch]$AllowErrors,
  [int]$Jobs = 4
)

$ErrorActionPreference = 'Stop'
if (-not (Test-Path $DumpFile)) { throw "Dump not found: $DumpFile" }
if ($Database -notmatch '^[a-z_][a-z0-9_]*$') { throw 'Database name must be lowercase letters, digits and _' }

$psql = Join-Path $PgBin 'psql.exe'
$pgRestore = Join-Path $PgBin 'pg_restore.exe'
$vacuumdb = Join-Path $PgBin 'vacuumdb.exe'

function Read-Secret([string]$Prompt) {
  $secure = Read-Host $Prompt -AsSecureString
  [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure))
}
$superPw = Read-Secret 'Password for postgres (superuser)'
$ownerPw = Read-Secret 'Password for dascnc_owner'

function Invoke-AsSuper([string]$Db, [string[]]$PsqlArgs) {
  $env:PGPASSWORD = $superPw
  & $psql -h 127.0.0.1 -U postgres -d $Db -v ON_ERROR_STOP=1 -q @PsqlArgs
  if ($LASTEXITCODE -ne 0) { throw "psql (postgres) failed on $Db" }
}

# 1. Database
$env:PGPASSWORD = $superPw
$exists = & $psql -h 127.0.0.1 -U postgres -d postgres -At -c "SELECT 1 FROM pg_database WHERE datname = '$Database';"
if ($exists -eq '1') {
  if (-not $Recreate) { throw "Database $Database already exists. Re-run with -Recreate to drop and restore it again." }
  Write-Host "Dropping $Database ..."
  Invoke-AsSuper 'postgres' @('-c', "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '$Database' AND pid <> pg_backend_pid();")
  Invoke-AsSuper 'postgres' @('-c', "DROP DATABASE `"$Database`";")
}
Write-Host "Creating $Database ..."
Invoke-AsSuper 'postgres' @('-c', "CREATE DATABASE `"$Database`" OWNER dascnc_owner ENCODING 'UTF8' TEMPLATE template0;")
Invoke-AsSuper 'postgres' @('-c', "REVOKE ALL ON DATABASE `"$Database`" FROM PUBLIC; GRANT CONNECT, TEMPORARY ON DATABASE `"$Database`" TO dascnc_owner; GRANT CONNECT ON DATABASE `"$Database`" TO authenticator;")
Invoke-AsSuper $Database @('-f', (Join-Path $DeployDir 'db-setup.sql'))
foreach ($ext in $Extensions) {
  if ($ext -notmatch '^[a-z0-9_-]+$') { throw "Bad extension name: $ext" }
  Invoke-AsSuper $Database @('-c', "CREATE EXTENSION IF NOT EXISTS `"$ext`" WITH SCHEMA extensions;")
}

# 2. Restore with a filtered table of contents
$workDir = Split-Path -Parent (Resolve-Path $DumpFile)
$tocAll = Join-Path $workDir 'restore_toc_all.txt'
$tocUse = Join-Path $workDir 'restore_toc_filtered.txt'
$logFile = Join-Path $workDir "restore_$Database`_$(Get-Date -Format 'yyyyMMdd_HHmmss').log"

& $pgRestore -l $DumpFile | Set-Content -Encoding utf8 $tocAll
if ($LASTEXITCODE -ne 0) { throw 'pg_restore -l failed (is this a dumpSupabase.ps1 file?)' }

$skipPatterns = @(
  ' POLICY ',
  ' ROW SECURITY ',
  ' ACL ',
  ' DEFAULT ACL ',
  ' PUBLICATION ',
  ' EVENT TRIGGER ',
  ' SCHEMA - public ',
  ' COMMENT - SCHEMA public '
)
# Foreign keys into Supabase-only schemas (auth.users, storage.objects) cannot exist locally
$postData = (& $pgRestore --section=post-data -f - $DumpFile) -join "`n"
if ($LASTEXITCODE -ne 0) { throw 'pg_restore --section=post-data failed' }
$supabaseFks = [regex]::Matches($postData, 'ALTER TABLE ONLY public\.("?[^\s"]+"?)\s+ADD CONSTRAINT ("?[^\s"]+"?) FOREIGN KEY [^;]*REFERENCES (auth|storage)\.') |
  ForEach-Object { " FK CONSTRAINT public $($_.Groups[1].Value.Trim('"')) $($_.Groups[2].Value.Trim('"')) " }
foreach ($fk in $supabaseFks) { Write-Host "Skipping Supabase foreign key:$fk" }

$skipped = 0
Get-Content $tocAll | Where-Object {
  $line = $_
  $drop = $false
  foreach ($p in @($skipPatterns + $supabaseFks)) { if ($line.Contains($p)) { $drop = $true; break } }
  if ($drop -and -not $line.StartsWith(';')) { $script:skipped++; return $false }
  return $true
} | Set-Content -Encoding utf8 $tocUse
Write-Host "Skipping $skipped Supabase-only TOC entries (policies, RLS, grants)."

Write-Host "Restoring into $Database with $Jobs jobs (log: $logFile) ..."
$env:PGPASSWORD = $ownerPw
# pg_restore --verbose writes progress to stderr; Windows PowerShell would treat that as a terminating error
$ErrorActionPreference = 'Continue'
& $pgRestore -h 127.0.0.1 -U dascnc_owner -d $Database `
  --no-owner --no-privileges `
  --use-list=$tocUse `
  --jobs=$Jobs `
  --verbose $DumpFile 2>&1 | ForEach-Object { "$_" } | Set-Content -Encoding utf8 $logFile
$restoreExit = $LASTEXITCODE
$ErrorActionPreference = 'Stop'

$errors = Select-String -Path $logFile -Pattern 'error:' -SimpleMatch
if ($errors) {
  Write-Warning "$($errors.Count) error line(s) during restore:"
  $errors | Select-Object -First 25 | ForEach-Object { Write-Host "  $($_.Line)" }
  if (-not $AllowErrors) {
    throw "Restore had errors. Read $logFile, fix the cause, and re-run with -Recreate (or -AllowErrors if they are harmless)."
  }
} elseif ($restoreExit -ne 0) {
  throw "pg_restore exited with $restoreExit. See $logFile"
}

# 3. Migrations bookkeeping + grants.sql + PostgREST reload, then statistics
$env:PGPASSWORD = $ownerPw
& (Join-Path $DeployDir 'apply-migrations.ps1') -Psql $psql -Database $Database -MigrationsDir $MigrationsDir -MarkAllApplied

& $vacuumdb -h 127.0.0.1 -U dascnc_owner -d $Database --analyze-only --quiet
if ($LASTEXITCODE -ne 0) { Write-Warning 'ANALYZE failed; run it manually later.' }

$env:PGPASSWORD = $null
Write-Host ''
Write-Host "Restore of $Database complete."
Write-Host 'Next: run rewriteStorageUrls.sql, copyStorage.js, then verifyMigration.js.'
