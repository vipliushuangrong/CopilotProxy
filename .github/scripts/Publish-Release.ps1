param([string]$EventName, [string]$Ref, [string]$Version, [string]$Repository, [string]$ArtifactDirectory)
$ErrorActionPreference = 'Stop'
try {
    if ($EventName -ne 'push' -or -not $Ref.StartsWith('refs/tags/')) { Write-Host 'Validation only; no release requested.'; exit 0 }
    if ($Version -notmatch '^\d+\.\d+\.\d+(\.\d+)?$' -or $Ref -cne "refs/tags/v$Version") {
        throw 'Release tag must exactly match the project Version.'
    }
    $tag = "v$Version"
    & gh release view $tag --repo $Repository
    if ($LASTEXITCODE -eq 0) { Write-Host 'Release already exists; preserving it unchanged.'; exit 0 }
    $archives = @(Get-ChildItem -LiteralPath $ArtifactDirectory -Filter '*.zip' -File | ForEach-Object FullName)
    if (-not $archives.Count) { throw 'No validated archives to release.' }
    & gh release create $tag @archives --verify-tag --repo $Repository --title $tag --generate-notes
    if ($LASTEXITCODE -ne 0) { throw 'Release creation failed; existing history was not changed.' }
    exit 0
} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }
