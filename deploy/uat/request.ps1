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
# Plain .NET file calls: Move-Item gave "Access is denied" for this account on the UAT server (31 Dec 2026).
# The file name says everything, so an empty file is enough and nothing has to be renamed.
[System.IO.File]::WriteAllText((Join-Path $inbox "$name.req"), '')
Write-Host 'Request sent. The server picks it up within a minute.'
$until = (Get-Date).AddMinutes($WaitMinutes)
while (-not [System.IO.File]::Exists($result)) {
  if ((Get-Date) -gt $until) { Write-Host 'No answer from the deploy task. Check logs\deploy.log on the server.'; exit 1 }
  Start-Sleep -Seconds 3
}
$lines = @([System.IO.File]::ReadAllLines($result))
$lines | Select-Object -Skip 1 | ForEach-Object { Write-Host $_ }
if ($lines[0] -ne 'OK') { exit 1 }
