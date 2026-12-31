# Called by the GitHub runner after the tests pass. It has no admin rights: it leaves a request and shows the result.
param(
  [Parameter(Mandatory)][ValidateSet('server', 'pwa')][string]$Repo,
  [Parameter(Mandatory)][ValidatePattern('^[0-9a-f]{40}$')][string]$Sha,
  [Parameter(Mandatory)][ValidatePattern('^[0-9]+-[0-9]+$')][string]$Run,
  [string]$Data = 'C:\apps\namra-data',
  [int]$WaitMinutes = 18
)
$ErrorActionPreference = 'Stop'
$name = "$Repo-$Sha-$Run"
$inbox = Join-Path (Join-Path $Data 'deploy') 'inbox'
$result = Join-Path (Join-Path (Join-Path $Data 'deploy') 'results') "$name.txt"
Set-Content -Path (Join-Path $inbox "$name.tmp") -Value $Sha
Move-Item (Join-Path $inbox "$name.tmp") (Join-Path $inbox "$name.req") -Force
Write-Host 'Request sent. The server picks it up within a minute.'
$until = (Get-Date).AddMinutes($WaitMinutes)
while (-not (Test-Path $result)) {
  if ((Get-Date) -gt $until) { Write-Host 'No answer from the deploy task. Check logs\deploy.log on the server.'; exit 1 }
  Start-Sleep -Seconds 3
}
$lines = @(Get-Content $result -Encoding UTF8)
$lines | Select-Object -Skip 1 | ForEach-Object { Write-Host $_ }
if ($lines[0] -ne 'OK') { exit 1 }
