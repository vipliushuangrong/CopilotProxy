param([Parameter(Mandatory=$true)][string]$Destination)
$ErrorActionPreference = 'Stop'
try {
    $distribution = Join-Path $PSScriptRoot '.dist'
    $manifest = Get-Content -LiteralPath "$distribution/distribution.json" -Raw | ConvertFrom-Json
    $target = [IO.Path]::GetFullPath($Destination)
    if (Test-Path -LiteralPath $target) { throw 'Package destination must be new.' }
    New-Item -ItemType Directory -Path $target | Out-Null
    foreach ($entry in $manifest.files) {
        $relative = ([string]$entry.path).Replace('\', '/')
        if ($relative -match '(^|/)(\.env(?:\.(?!example(?:/|$))[^/]*)?|\.cache|\.dist|\.\.)(/|$)' -or [IO.Path]::IsPathRooted($relative)) {
            throw "Forbidden distribution entry: $relative"
        }
        $source = [IO.Path]::GetFullPath((Join-Path $distribution $relative))
        if (-not $source.StartsWith([IO.Path]::GetFullPath($distribution) + [IO.Path]::DirectorySeparatorChar)) { throw 'Invalid distribution path.' }
        if ((Get-FileHash -LiteralPath $source -Algorithm SHA256).Hash -ne $entry.sha256) { throw "Distribution hash mismatch: $relative" }
        $destinationFile = Join-Path $target $relative
        New-Item -ItemType Directory -Path (Split-Path $destinationFile) -Force | Out-Null
        Copy-Item -LiteralPath $source -Destination $destinationFile
    }
    Copy-Item -LiteralPath "$distribution/distribution.json" -Destination $target
    Write-Host "[INFO] Clean package: $target"
    exit 0
} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }
