<#
.SYNOPSIS
  Lock inbound traffic: only HTTPS (IIS) and RDP reach the server.
  Explicitly blocks Postgres, PostgREST, Node API and OCR ports from the network.
  Run elevated.
#>
$ErrorActionPreference = 'Stop'

$block = @(
  @{ Name = 'DasCNC Block Postgres 5432'; Port = 5432 },
  @{ Name = 'DasCNC Block PostgREST 3010'; Port = 3010 },
  @{ Name = 'DasCNC Block Node API 3001'; Port = 3001 },
  @{ Name = 'DasCNC Block OCR 8000'; Port = 8000 },
  @{ Name = 'DasCNC Block OCR 8002'; Port = 8002 },
  @{ Name = 'DasCNC Block rehearsal API 3002'; Port = 3002 }
)

foreach ($rule in $block) {
  Get-NetFirewallRule -DisplayName $rule.Name -ErrorAction SilentlyContinue | Remove-NetFirewallRule
  New-NetFirewallRule -DisplayName $rule.Name -Direction Inbound -Protocol TCP `
    -LocalPort $rule.Port -RemoteAddress Any -Action Block -Profile Any | Out-Null
  Write-Host "Blocked inbound TCP $($rule.Port)"
}

$allow = @(
  @{ Name = 'DasCNC Allow HTTPS 443'; Port = 443 },
  @{ Name = 'DasCNC Allow HTTP 80 (redirect)'; Port = 80 }
)
foreach ($rule in $allow) {
  Get-NetFirewallRule -DisplayName $rule.Name -ErrorAction SilentlyContinue | Remove-NetFirewallRule
  New-NetFirewallRule -DisplayName $rule.Name -Direction Inbound -Protocol TCP `
    -LocalPort $rule.Port -Action Allow -Profile Any | Out-Null
  Write-Host "Allowed inbound TCP $($rule.Port)"
}

Write-Host 'RDP (3389) rule left as configured by Windows. Restrict it to your LAN in Windows Firewall if not already.'
