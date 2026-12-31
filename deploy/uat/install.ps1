# One-time setup of the UAT deploy task. Run in PowerShell as Administrator on the UAT server. Safe to run again,
# and needed again after deploy.ps1 or request.ps1 changes: the running copies are outside the repo on purpose.
$ErrorActionPreference = 'Stop'
$target = 'C:\apps\services\deploy'
$data = 'C:\apps\namra-data'
New-Item -ItemType Directory -Force $target, "$data\deploy\inbox", "$data\deploy\results", "$data\backups", "$data\logs" | Out-Null
Copy-Item "$PSScriptRoot\deploy.ps1", "$PSScriptRoot\request.ps1" $target -Force

function Grant([string[]]$params) {
  & icacls.exe @params | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "Setting folder rights failed: $($params[0])" }
}
# Administrators and SYSTEM: full. Other accounts on this server: read the programs, never change them.
Grant @('C:\apps', '/inheritance:r', '/grant:r', '*S-1-5-32-544:(OI)(CI)F', '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-545:(OI)(CI)RX')
# Data (photos, logs, backups): not readable by other accounts. The app itself runs as LOCAL SERVICE.
Grant @($data, '/inheritance:r', '/grant:r', '*S-1-5-32-544:(OI)(CI)F', '*S-1-5-18:(OI)(CI)F', '*S-1-5-19:(OI)(CI)M')
# The GitHub runner (NETWORK SERVICE) may leave a request and read the result, nothing else
Grant @("$data\deploy\inbox", '/grant:r', '*S-1-5-20:(OI)(CI)M')
Grant @("$data\deploy\results", '/grant:r', '*S-1-5-20:(OI)(CI)RX')
Grant @("$data\backups", '/grant:r', 'NT SERVICE\MSSQL$SQLEXPRESS:(OI)(CI)M')

$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File $target\deploy.ps1"
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 1)
$principal = New-ScheduledTaskPrincipal -UserId "$env:COMPUTERNAME\$env:USERNAME" -LogonType S4U -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 30) -StartWhenAvailable
Register-ScheduledTask -TaskName 'Namra UAT Deploy' -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null

Restart-Service NamraApi, NamraWeb # proves that both still work with the new folder rights
Start-Sleep -Seconds 10
Get-Service NamraApi, NamraWeb | Format-Table Name, Status
Start-ScheduledTask -TaskName 'Namra UAT Deploy'
Start-Sleep -Seconds 10
$info = Get-ScheduledTaskInfo -TaskName 'Namra UAT Deploy'
$health = Invoke-RestMethod http://localhost:4000/api/v1/health
"Deploy task result: $($info.LastTaskResult) (0 = OK) | API database: $($health.data.db)"
