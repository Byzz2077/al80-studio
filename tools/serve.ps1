# AL80 Studio local server for Windows: no Python or Node needed.
#
# Serves this folder on http://localhost:8137 and opens it in Edge (WebHID needs a Chromium
# browser; Firefox can't talk to the keyboard). Answers on localhost only, never outside the app
# folder, and never hidden files (.git, host/.env with Spotify tokens). Close the window to stop.
#
# Written for the PowerShell 5.1 that ships with Windows; also runs on PowerShell 7.

param(
    [int]$Port = 8137,
    [switch]$NoBrowser
)

$ErrorActionPreference = 'Stop'
$root = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$rootPrefix = $root.TrimEnd([System.IO.Path]::DirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
$url = "http://localhost:$Port/"

# ES modules only load with a JavaScript content type, so types are set here, not guessed.
$types = @{
    '.html' = 'text/html; charset=utf-8'
    '.js' = 'text/javascript; charset=utf-8'
    '.mjs' = 'text/javascript; charset=utf-8'
    '.css' = 'text/css; charset=utf-8'
    '.json' = 'application/json; charset=utf-8'
    '.webmanifest' = 'application/manifest+json'
    '.svg' = 'image/svg+xml'
    '.png' = 'image/png'
    '.gif' = 'image/gif'
    '.jpg' = 'image/jpeg'
    '.jpeg' = 'image/jpeg'
    '.webp' = 'image/webp'
    '.ico' = 'image/x-icon'
    '.woff2' = 'font/woff2'
    '.txt' = 'text/plain; charset=utf-8'
    '.md' = 'text/plain; charset=utf-8'
}

function Send-Status($res, [int]$code, [string]$text) {
    $res.StatusCode = $code
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($text)
    $res.ContentType = 'text/plain; charset=utf-8'
    $res.ContentLength64 = $bytes.Length
    $res.OutputStream.Write($bytes, 0, $bytes.Length)
}

# Map a request path to a file inside the app folder, or $null.
function Resolve-AppFile([string]$path) {
    $rel = [System.Uri]::UnescapeDataString($path).TrimStart('/')
    if ($rel -eq '') { $rel = 'index.html' }
    foreach ($part in ($rel -split '[\\/]')) {
        if ($part.StartsWith('.')) { return $null } # hidden files and any '..'
    }
    $full = [System.IO.Path]::GetFullPath((Join-Path $root $rel))
    if (-not $full.StartsWith($rootPrefix, [System.StringComparison]::OrdinalIgnoreCase)) { return $null }
    if (Test-Path -LiteralPath $full -PathType Container) { $full = Join-Path $full 'index.html' }
    if (Test-Path -LiteralPath $full -PathType Leaf) { return $full }
    return $null
}

$listener = New-Object System.Net.HttpListener
$listener.Prefixes.Add($url)
try {
    $listener.Start()
} catch {
    Write-Host "Could not start on port $Port. Is AL80 Studio already running in another window?" -ForegroundColor Red
    Write-Host "(Close that window, or run: start.bat -Port 8138)"
    exit 1
}

Write-Host ''
Write-Host "  AL80 Studio is running at $url" -ForegroundColor Green
Write-Host '  Keep this window open while you use it. Close it to stop.'
Write-Host ''

if (-not $NoBrowser) {
    $opened = $false
    foreach ($browser in @('msedge', 'chrome', 'brave')) {
        try { Start-Process $browser $url; $opened = $true; break } catch { }
    }
    if (-not $opened) {
        Write-Host "  Open $url in Edge or Chrome (Firefox can't talk to the keyboard)." -ForegroundColor Yellow
    }
}

try {
    while ($listener.IsListening) {
        $ctx = $listener.GetContext()
        $req = $ctx.Request
        $res = $ctx.Response
        try {
            if ($req.HttpMethod -ne 'GET' -and $req.HttpMethod -ne 'HEAD') {
                Send-Status $res 405 'Method not allowed'
                continue
            }
            $file = Resolve-AppFile $req.Url.AbsolutePath
            if (-not $file) {
                Send-Status $res 404 'Not found'
                continue
            }
            $ext = [System.IO.Path]::GetExtension($file).ToLowerInvariant()
            $type = $types[$ext]
            if (-not $type) { $type = 'application/octet-stream' }
            $bytes = [System.IO.File]::ReadAllBytes($file)
            $res.ContentType = $type
            $res.AddHeader('Cache-Control', 'no-store')
            $res.AddHeader('X-Content-Type-Options', 'nosniff')
            $res.ContentLength64 = $bytes.Length
            if ($req.HttpMethod -eq 'GET') { $res.OutputStream.Write($bytes, 0, $bytes.Length) }
        } catch {
            try { Send-Status $res 500 'Server error' } catch { }
        } finally {
            $res.Close()
        }
    }
} finally {
    $listener.Stop()
}
