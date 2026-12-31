# Connects this server to the two GitHub repos. Run in PowerShell as Administrator on the UAT server.
# The runners work as NETWORK SERVICE, without admin rights. Each token comes from GitHub, works for one hour and is not saved.
param([ValidateSet('server', 'pwa')][string[]]$Repo = @('server', 'pwa'))
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$names = @{ server = 'uat_device'; pwa = 'uat_device_frontend' }

$release = Invoke-RestMethod 'https://api.github.com/repos/actions/runner/releases/latest'
$asset = $release.assets | Where-Object { $_.name -match '^actions-runner-win-x64-[0-9.]+\.zip$' } | Select-Object -First 1
if (-not $asset -or $asset.digest -notmatch '^sha256:[0-9a-f]{64}$') { throw 'Could not find the runner download with its checksum' }
$zip = Join-Path $env:TEMP $asset.name
Invoke-WebRequest $asset.browser_download_url -OutFile $zip -UseBasicParsing
if ((Get-FileHash $zip).Hash -ne $asset.digest.Substring(7)) { throw 'File check FAILED, nothing was installed' }

foreach ($r in $Repo) {
  $dir = "C:\apps\services\runner-$r"
  if (Test-Path "$dir\.runner") { "$r runner is already installed"; continue }
  $page = "https://github.com/devnaveen136911/$($names[$r])/settings/actions/runners/new?arch=x64&os=win"
  "`n$r token: open $page and copy the value after --token"
  $secure = Read-Host "Token for $($names[$r])" -AsSecureString
  $token = (New-Object System.Net.NetworkCredential('', $secure)).Password.Trim()
  New-Item -ItemType Directory -Force $dir | Out-Null
  Expand-Archive $zip $dir -Force
  Push-Location $dir
  try {
    & .\config.cmd --unattended --url "https://github.com/devnaveen136911/$($names[$r])" --token $token --name "namra-uat-$r" --labels uat --runasservice --replace
    if ($LASTEXITCODE -ne 0) { throw "The $r runner was not installed" }
  } finally { Pop-Location; $token = $null }
}
Get-Service 'actions.runner.*' | Format-Table Name, Status -AutoSize
