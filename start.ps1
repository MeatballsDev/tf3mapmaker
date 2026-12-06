# Starts the TF3 Map Maker server and opens it in the default browser.
# Close this window to stop the server.
param([int]$Port = 8765)
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$url = "http://localhost:$Port/"
$Host.UI.RawUI.WindowTitle = "TF3 Map Maker - $url (close to stop)"

# already running (e.g. a second double-click)? just open the browser
try {
  Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 2 | Out-Null
  Start-Process $url
  exit
} catch { }

# open the browser shortly after the server starts listening
Start-Job -ScriptBlock { param($u) Start-Sleep -Seconds 2; Start-Process $u } -ArgumentList $url | Out-Null
& (Join-Path $here 'serve.ps1') -Port $Port
