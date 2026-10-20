param([string]$BunPath = "")
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path "$PSScriptRoot/../..").Path
if (-not $BunPath) {
    $bun = Get-Command bun.exe -ErrorAction SilentlyContinue
    if ($bun) { $BunPath = $bun.Source }
}
& node "$PSScriptRoot/build-smoke.mjs" $root $BunPath
exit $LASTEXITCODE
