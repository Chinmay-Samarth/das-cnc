<#
.SYNOPSIS
  Run a second, throwaway copy of the API against the local database while
  production keeps running on Supabase. Use it for the rehearsal click-through.

  - API on 127.0.0.1:3002 with DB_MODE=local (values below override server\.env)
  - Tally push and shared-folder invoice import are OFF so the rehearsal cannot
    post duplicate vouchers or take files that production should import
  - Client built against this API and served on http://localhost:4173

  Open http://localhost:4173 in a browser ON THE SERVER, log in, test, then
  press Ctrl+C here. Nothing in production changes.
#>
param(
  [string]$AppDir = 'C:\apps\das-cnc',
  [int]$ApiPort = 3002,
  [int]$WebPort = 4173
)

$ErrorActionPreference = 'Stop'

if (-not (Select-String -Path (Join-Path $AppDir 'server\.env') -Pattern '^\s*PGRST_JWT_SECRET\s*=' -Quiet)) {
  throw 'Add PGRST_JWT_SECRET and STORAGE_ROOT to server\.env first (leave DB_MODE unset until cutover).'
}

Push-Location (Join-Path $AppDir 'client')
try {
  $env:VITE_API_URL = "http://localhost:$ApiPort/api"
  npm run build -- --outDir dist-rehearsal --emptyOutDir
  if ($LASTEXITCODE -ne 0) { throw 'Client build failed' }
  $web = Start-Process -PassThru -NoNewWindow npx.cmd -ArgumentList @('vite', 'preview', '--outDir', 'dist-rehearsal', '--port', "$WebPort", '--strictPort', '--host', '127.0.0.1')
} finally {
  Remove-Item Env:VITE_API_URL -ErrorAction SilentlyContinue
  Pop-Location
}

$env:DB_MODE = 'local'
$env:PORT = "$ApiPort"
$env:HOST = '127.0.0.1'
$env:FRONTEND_URL = "http://localhost:$WebPort,http://127.0.0.1:$WebPort"
$env:TALLY_ENABLED = 'false'
$env:INVOICE_IMPORT_ENABLED = 'false'

Write-Host "Rehearsal: open http://localhost:$WebPort  (API http://localhost:$ApiPort, DB_MODE=local). Ctrl+C to stop."
Push-Location (Join-Path $AppDir 'server')
try {
  node index.js
} finally {
  Pop-Location
  if ($web -and -not $web.HasExited) { Stop-Process -Id $web.Id -Force }
}
