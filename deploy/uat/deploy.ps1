# UAT deploy worker. Runs on the UAT server every minute as a scheduled task (see install.ps1).
# GitHub only leaves a request in the inbox after the tests pass. This script deploys it and writes a result.
param(
  [string]$Root = 'C:\apps\namra',
  [string]$Data = 'C:\apps\namra-data',
  [string]$HealthUrl = 'http://localhost:4000/api/v1/health',
  [int]$HealthTries = 30,
  [switch]$SkipBackup
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$machinePath = [Environment]::GetEnvironmentVariable('Path', 'Machine')
if ($machinePath) { $env:Path = "$machinePath;$env:Path" } # finds Node and Git also right after they were installed
if (-not $env:HOME) { $env:HOME = $env:USERPROFILE } # Git's ssh finds the read-only keys here

$inbox = Join-Path (Join-Path $Data 'deploy') 'inbox'
$results = Join-Path (Join-Path $Data 'deploy') 'results'
$backups = Join-Path $Data 'backups'
$logFile = Join-Path (Join-Path $Data 'logs') 'deploy.log'
$server = Join-Path $Root 'server'
$pwa = Join-Path $Root 'pwa'
$database = Join-Path (Join-Path $Root 'database') 'device-finance'
$script:lines = New-Object System.Collections.Generic.List[string]

function Say([string]$text) {
  $line = '{0} {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $text
  $script:lines.Add($line)
  Add-Content -Path $logFile -Value $line -Encoding UTF8
}

# Runs a program, logs its output and stops on a bad exit code
function Invoke-Tool([string]$dir, [string]$exe, [string[]]$params) {
  Say "> $exe $($params -join ' ')"
  $ErrorActionPreference = 'Continue' # programs also write normal messages to the error stream
  Push-Location $dir
  try {
    & $exe @params 2>&1 | ForEach-Object { if ("$_".Trim()) { Say "    $_" } }
    $code = $LASTEXITCODE
  } finally { Pop-Location }
  if ($code -ne 0) { throw "$exe $($params[0]) failed (exit code $code)" }
}

function Get-Commit([string]$dir, [string]$ref) {
  $ErrorActionPreference = 'Continue'
  $value = & git -C $dir rev-parse --verify --quiet "$ref^{commit}" 2>$null
  if ($LASTEXITCODE -ne 0 -or -not $value) { throw "Commit $ref was not found" }
  return "$value".Trim()
}

function Test-Ancestor([string]$dir, [string]$older, [string]$newer) {
  $ErrorActionPreference = 'Continue'
  & git -C $dir merge-base --is-ancestor $older $newer 2>$null
  return ($LASTEXITCODE -eq 0)
}

function Test-FileChanged([string]$dir, [string]$from, [string]$to, [string]$file) {
  $ErrorActionPreference = 'Continue'
  & git -C $dir diff --quiet $from $to -- $file 2>$null
  return ($LASTEXITCODE -ne 0)
}

# Only a commit that is on main may be deployed. Returns $false when a newer one is already live.
function Test-Request([string]$dir, [string]$sha) {
  Invoke-Tool $dir 'git' @('fetch', '--quiet', 'origin', 'main')
  $null = Get-Commit $dir $sha
  if (-not (Test-Ancestor $dir $sha 'origin/main')) { throw 'This commit is not on main' }
  $live = Get-Commit $dir 'HEAD'
  if ($sha -ne $live -and (Test-Ancestor $dir $sha $live)) {
    Say "A newer version ($($live.Substring(0, 7))) is already live. Nothing to do."
    return $false
  }
  return $true
}

function Wait-Health {
  for ($i = 0; $i -lt $HealthTries; $i++) {
    Start-Sleep -Seconds 2
    try {
      $reply = Invoke-RestMethod -Uri $HealthUrl -TimeoutSec 5
      if ($reply.ok -and $reply.data.db -eq 'up') { Say 'Health check OK, database up'; return }
    } catch { } # not started yet
  }
  throw 'Health check failed: the API did not answer, or the database is down'
}

function Backup-Database {
  if ($SkipBackup) { return }
  $file = Join-Path $backups ("DeviceFinance_{0}.bak" -f (Get-Date -Format 'yyyyMMdd_HHmmss'))
  $connection = New-Object System.Data.SqlClient.SqlConnection('Server=tcp:localhost,1433;Integrated Security=True;TrustServerCertificate=True')
  $connection.Open()
  try {
    $command = $connection.CreateCommand()
    $command.CommandTimeout = 600
    $command.CommandText = 'BACKUP DATABASE DeviceFinance TO DISK = @file WITH INIT, CHECKSUM'
    [void]$command.Parameters.AddWithValue('@file', $file)
    [void]$command.ExecuteNonQuery()
  } finally { $connection.Close() }
  Say "Database backup: $(Split-Path $file -Leaf)"
  Get-ChildItem $backups -Filter 'DeviceFinance_*.bak' | Sort-Object Name -Descending | Select-Object -Skip 10 | Remove-Item -Force
}

function Set-ServerCode([string]$serverSha, [string]$databaseSha, [bool]$packages) {
  Invoke-Tool $server 'git' @('reset', '--hard', '--quiet', $serverSha)
  Invoke-Tool $database 'git' @('reset', '--hard', '--quiet', $databaseSha)
  if ($packages) { Invoke-Tool $server 'npm.cmd' @('ci', '--omit=dev', '--no-audit', '--no-fund') }
}

function Publish-Server([string]$sha) {
  if (-not (Test-Request $server $sha)) { return }
  Invoke-Tool $database 'git' @('fetch', '--quiet', 'origin', 'main')
  $oldServer = Get-Commit $server 'HEAD'
  $oldDatabase = Get-Commit $database 'HEAD'
  $newDatabase = Get-Commit $database 'origin/main'
  $packages = (Test-FileChanged $server $oldServer $sha 'package-lock.json') -or -not (Test-Path (Join-Path $server 'node_modules'))
  Say "API: $($oldServer.Substring(0, 7)) -> $($sha.Substring(0, 7)), database scripts: $($oldDatabase.Substring(0, 7)) -> $($newDatabase.Substring(0, 7))"
  Backup-Database
  try {
    Stop-Service NamraApi
    Set-ServerCode $sha $newDatabase $packages
    Invoke-Tool $server 'npm.cmd' @('run', 'db:migrate')
    Start-Service NamraApi
    Wait-Health
  } catch {
    Say "PROBLEM: $($_.Exception.Message)"
    Say 'Putting the previous version back'
    Stop-Service NamraApi
    Set-ServerCode $oldServer $oldDatabase $packages
    Start-Service NamraApi
    Wait-Health
    Say 'The previous version is live again. Database changes are not undone; use the backup if needed.'
    throw 'The new API version was not deployed'
  }
}

function Move-Folder([string]$from, [string]$to) {
  for ($i = 1; ; $i++) {
    try { Move-Item -LiteralPath $from -Destination $to; return }
    catch { if ($i -ge 10) { throw }; Start-Sleep -Seconds 1 } # a file is being served right now
  }
}

function Publish-Pwa([string]$sha) {
  if (-not (Test-Request $pwa $sha)) { return }
  $old = Get-Commit $pwa 'HEAD'
  $packages = (Test-FileChanged $pwa $old $sha 'package-lock.json') -or -not (Test-Path (Join-Path $pwa 'node_modules'))
  Say "App: $($old.Substring(0, 7)) -> $($sha.Substring(0, 7))"
  $live = Join-Path $pwa 'dist'
  $next = Join-Path $pwa 'dist-next'
  $previous = Join-Path $pwa 'dist-previous'
  try {
    Invoke-Tool $pwa 'git' @('reset', '--hard', '--quiet', $sha)
    if ($packages) { Invoke-Tool $pwa 'npm.cmd' @('ci', '--no-audit', '--no-fund') }
    if (Test-Path $next) { Remove-Item $next -Recurse -Force }
    $env:VITE_API_MODE = 'http'
    $env:VITE_API_BASE_URL = '/api/v1'
    Invoke-Tool $pwa 'npm.cmd' @('run', 'build', '--', '--outDir', 'dist-next', '--emptyOutDir')
    if (-not (Test-Path (Join-Path $next 'index.html'))) { throw 'The build made no index.html' }
    # The live app stays untouched until the new one is complete
    if (Test-Path $previous) { Remove-Item $previous -Recurse -Force }
    if (Test-Path $live) { Move-Folder $live $previous }
    try { Move-Folder $next $live }
    catch { if (Test-Path $previous) { Move-Folder $previous $live }; throw }
  } catch {
    Say "PROBLEM: $($_.Exception.Message)"
    Invoke-Tool $pwa 'git' @('reset', '--hard', '--quiet', $old)
    if ($packages) { Remove-Item (Join-Path $pwa 'node_modules') -Recurse -Force -ErrorAction SilentlyContinue } # installed again next time
    throw 'The new app was not deployed. The previous app is still live.'
  }
}

$requests = Get-ChildItem $inbox -Filter '*.req' | Sort-Object LastWriteTime
foreach ($request in $requests) {
  $script:lines.Clear()
  if ($request.Name -notmatch '^(server|pwa)-([0-9a-f]{40})-([0-9]+-[0-9]+)\.req$') { Remove-Item $request.FullName -Force; continue }
  $repo = $Matches[1]
  $sha = $Matches[2]
  $status = 'OK'
  try {
    Say "=== Deploy $repo $($sha.Substring(0, 7)) ==="
    if ($repo -eq 'server') { Publish-Server $sha } else { Publish-Pwa $sha }
    Say 'DONE'
  } catch {
    $status = 'FAILED'
    Say "FAILED: $($_.Exception.Message)"
  }
  Remove-Item $request.FullName -Force
  $target = Join-Path $results ($request.BaseName + '.txt')
  Set-Content -Path "$target.tmp" -Value (@($status) + $script:lines.ToArray()) -Encoding UTF8
  Move-Item "$target.tmp" $target -Force
}
Get-ChildItem $results -Filter '*.txt' | Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-14) } | Remove-Item -Force
