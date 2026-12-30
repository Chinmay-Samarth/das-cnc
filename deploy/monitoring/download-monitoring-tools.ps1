<#
.SYNOPSIS
  Automatically downloads the latest Windows x64 binaries for postgres_exporter,
  windows_exporter, and prometheus from GitHub Releases into C:\apps\tools\monitoring\.

.EXAMPLE
  cd C:\apps\das-cnc\deploy\monitoring
  .\download-monitoring-tools.ps1
#>
param(
  [string]$ToolsRoot = 'C:\apps\tools\monitoring'
)

$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

New-Item -ItemType Directory -Force -Path $ToolsRoot | Out-Null

function Get-LatestAsset([string]$Repo, [string]$Pattern) {
  $headers = @{ 'User-Agent' = 'DasCNC-Monitoring-Setup' }
  $release = Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/releases/latest" -Headers $headers
  $asset = $release.assets | Where-Object { $_.name -match $Pattern } | Select-Object -First 1
  if (-not $asset) {
    throw "Could not find Windows amd64 asset matching '$Pattern' in $Repo ($($release.tag_name))."
  }
  return @{ Tag = $release.tag_name; Name = $asset.name; Url = $asset.browser_download_url }
}

function Install-Tool([string]$Repo, [string]$Pattern, [string]$SubDir, [string]$ExeName) {
  $destDir = Join-Path $ToolsRoot $SubDir
  New-Item -ItemType Directory -Force -Path $destDir | Out-Null

  $asset = Get-LatestAsset $Repo $Pattern
  Write-Host "Downloading $Repo $($asset.Tag) ($($asset.Name))..." -ForegroundColor Cyan

  $tmpDir = Join-Path $env:TEMP ("dascnc_" + $SubDir + "_" + [guid]::NewGuid().ToString('N').Substring(0, 8))
  New-Item -ItemType Directory -Force -Path $tmpDir | Out-Null
  try {
    $dlFile = Join-Path $tmpDir $asset.Name
    Invoke-WebRequest -Uri $asset.Url -OutFile $dlFile -UseBasicParsing

    if ($asset.Name -match '\.zip$') {
      Expand-Archive -Path $dlFile -DestinationPath $tmpDir -Force
      $exe = Get-ChildItem -Path $tmpDir -Filter $ExeName -Recurse | Select-Object -First 1
      if (-not $exe) { throw "$ExeName not found inside $($asset.Name)" }
      Copy-Item -LiteralPath $exe.FullName -Destination (Join-Path $destDir $ExeName) -Force
    } elseif ($asset.Name -match '\.tar\.gz$') {
      & tar.exe -xzf $dlFile -C $tmpDir
      if ($LASTEXITCODE -ne 0) { throw "tar failed extracting $($asset.Name)" }
      $exe = Get-ChildItem -Path $tmpDir -Filter $ExeName -Recurse | Select-Object -First 1
      if (-not $exe) { throw "$ExeName not found inside $($asset.Name)" }
      Copy-Item -LiteralPath $exe.FullName -Destination (Join-Path $destDir $ExeName) -Force
    } elseif ($asset.Name -match '\.exe$') {
      Copy-Item -LiteralPath $dlFile -Destination (Join-Path $destDir $ExeName) -Force
    } else {
      throw "Unsupported archive format: $($asset.Name)"
    }

    Write-Host "  Installed -> $(Join-Path $destDir $ExeName)" -ForegroundColor Green
  } finally {
    Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}

Install-Tool -Repo 'prometheus-community/postgres_exporter' -Pattern 'windows-amd64\.(zip|tar\.gz)$' -SubDir 'postgres_exporter' -ExeName 'postgres_exporter.exe'
Install-Tool -Repo 'prometheus-community/windows_exporter'  -Pattern 'windows_exporter-.*-amd64\.exe$' -SubDir 'windows_exporter'  -ExeName 'windows_exporter.exe'
Install-Tool -Repo 'prometheus/prometheus'                  -Pattern 'windows-amd64\.zip$'            -SubDir 'prometheus'        -ExeName 'prometheus.exe'

Write-Host ''
Write-Host 'All 3 monitoring binaries downloaded!' -ForegroundColor Green
Write-Host 'Next: install Grafana OSS (Windows MSI) if not installed yet, then run .\setup-monitoring.ps1' -ForegroundColor Yellow
