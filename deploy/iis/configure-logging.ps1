# Stop IIS from writing query strings to its W3C logs.
# Stored files are opened as /api/media/file/...?access_token=<jwt>; without this the
# login token of everyone who views an image or PDF would sit in C:\inetpub\logs.
# Run once as Administrator on the server.

$ErrorActionPreference = 'Stop'
$appcmd = Join-Path $env:windir 'system32\inetsrv\appcmd.exe'

# Default W3C fields minus UriQuery (cs-uri-query).
$fields = 'Date,Time,ClientIP,UserName,ServerIP,Method,UriStem,HttpStatus,Win32Status,TimeTaken,ServerPort,UserAgent,HttpSubStatus,Referer'

& $appcmd set config -section:system.applicationHost/sites "/siteDefaults.logFile.logExtFileFlags:$fields" /commit:apphost
if ($LASTEXITCODE -ne 0) { throw 'appcmd failed for siteDefaults' }

# Sites that override siteDefaults keep their own flags; set them too.
$sites = & $appcmd list site /text:name
foreach ($site in $sites) {
  & $appcmd set site "/site.name:$site" "/logFile.logExtFileFlags:$fields" | Out-Null
  Write-Host "Query strings no longer logged for site: $site"
}

Write-Host 'Done. Old log files in C:\inetpub\logs\LogFiles may still contain tokens from before this change; delete them if media links were already in use.'
