# Rebuilds docs/technical-notes.pdf from docs/technical-notes.html with headless Chrome,
# then copies it to web/public so the site serves it at /technical-notes.pdf.
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$chrome = @(
  "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
  "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
  "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe"
) | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $chrome) { throw 'Google Chrome not found.' }

$src = Join-Path $root 'docs\technical-notes.html'
$pdf = Join-Path $root 'docs\technical-notes.pdf'
$before = if (Test-Path $pdf) { (Get-Item $pdf).LastWriteTime } else { [datetime]::MinValue }
& $chrome --headless=new --disable-gpu --no-pdf-header-footer "--print-to-pdf=$pdf" "file:///$($src -replace '\\','/')" 2>$null
for ($i = 0; $i -lt 20 -and -not ((Test-Path $pdf) -and (Get-Item $pdf).LastWriteTime -gt $before); $i++) { Start-Sleep -Milliseconds 500 }
if (-not ((Get-Item $pdf).LastWriteTime -gt $before)) { throw 'PDF was not regenerated.' }

$public = Join-Path $root 'web\public'
New-Item -ItemType Directory -Force $public | Out-Null
Copy-Item $pdf (Join-Path $public 'technical-notes.pdf') -Force
Write-Host "Built $pdf and copied to web/public (served at /technical-notes.pdf after the next deploy)."
