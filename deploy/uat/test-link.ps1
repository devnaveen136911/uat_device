# Makes one secret link for the UAT site. A phone that opens the link once may use the app from any network for 30 days.
# Without it the app screens load, but every server call is refused. Run in PowerShell as Administrator on the UAT server.
# Run again for a new link (the old link and all phones that used it stop working). -Off removes the lock.
param([string]$Folder = 'C:\apps\services\web', [string]$Site = 'uat.dealer.namra.in', [switch]$Off)
$ErrorActionPreference = 'Stop'

$file = Join-Path $Folder 'Caddyfile'
$caddy = (Get-ChildItem $Folder -Filter 'caddy*.exe' | Select-Object -First 1).FullName
if (-not (Test-Path $file) -or -not $caddy) { throw "Caddyfile or caddy.exe was not found in $Folder" }
$old = [System.IO.File]::ReadAllText($file)
$text = [regex]::Replace($old, '(?s)[ \t]*# test-link start.*?# test-link end\r?\n', '')

if (-not $Off) {
  $bytes = New-Object byte[] 20
  $random = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  $random.GetBytes($bytes)
  $code = -join ($bytes | ForEach-Object { $_.ToString('x2') })

  $open = @'
	# test-link start
	@testopen path /api/open/CODE
	header @testopen Set-Cookie "uat_pass=CODE; Path=/; Max-Age=2592000; Secure; HttpOnly; SameSite=Lax"
	header @testopen Cache-Control no-store
	redir @testopen / 302
	# test-link end

'@
  $lock = @'
		# test-link start
		@locked not header_regexp Cookie (^|;\s*)uat_pass=CODE(;|$)
		header @locked Content-Type application/json
		respond @locked `{"ok":false,"code":"FORBIDDEN","message":"This phone is not added for testing. Open the test link once in Chrome."}` 403
		# test-link end

'@
  $start = [regex]::Match($text, '(?m)^' + [regex]::Escape($Site) + '[ \t]*\{[ \t]*\r?\n')
  if (-not $start.Success) { throw "The block for $Site was not found. Nothing was changed." }
  $text = $text.Insert($start.Index + $start.Length, $open.Replace('CODE', $code))
  $api = [regex]::Match($text, '(?m)^[ \t]*handle /api/\*[ \t]*\{[ \t]*\r?\n')
  if (-not $api.Success) { throw 'The /api block was not found. Nothing was changed.' }
  $text = $text.Insert($api.Index + $api.Length, $lock.Replace('CODE', $code))
}

function Get-Status([string]$cookie) {
  $arguments = @('-s', '-o', 'NUL', '-w', '%{http_code}', '--max-time', '5', '--ssl-no-revoke', '--resolve', "${Site}:443:127.0.0.1")
  if ($cookie) { $arguments += @('-H', "Cookie: uat_pass=$cookie") }
  return [string](& curl.exe @arguments "https://$Site/api/v1/health")
}
function Wait-Status([string]$cookie, [string]$want) {
  for ($i = 0; $i -lt 15; $i++) {
    if ((Get-Status $cookie) -eq $want) { return $true }
    Start-Sleep -Seconds 2
  }
  return $false
}

[System.IO.File]::WriteAllText("$file.before-test-link", $old)
try {
  [System.IO.File]::WriteAllText($file, $text)
  $ErrorActionPreference = 'Continue'
  $check = & $caddy adapt --config $file --adapter caddyfile 2>&1
  $bad = $LASTEXITCODE -ne 0
  $ErrorActionPreference = 'Stop'
  if ($bad) { throw "The new setting is not valid: $($check | Select-Object -Last 1)" }
  Restart-Service NamraWeb
  if ($Off) {
    if (-not (Wait-Status '' '200')) { throw 'The site did not answer' }
  } else {
    if (-not (Wait-Status $code '200')) { throw 'The site did not answer with the new link' }
    if ((Get-Status '') -ne '403') { throw 'The site still answers without the link' }
  }
} catch {
  [System.IO.File]::WriteAllText($file, $old)
  Restart-Service NamraWeb
  throw "Stopped, the old setting is back. $($_.Exception.Message)"
}

if ($Off) { 'Lock removed. Keep port 443 limited to the office IP in AWS.'; return }
"`nLOCK IS ON. Open this once in Chrome on each test phone:`n`n   https://$Site/api/open/$code`n"
'Anyone with this link can use the test site. Share it only with your testers.'
