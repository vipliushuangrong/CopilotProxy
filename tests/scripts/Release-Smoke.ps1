$ErrorActionPreference = 'Stop'
$root = (Resolve-Path "$PSScriptRoot/../..").Path
$scratch = Join-Path $env:TEMP ('Snet release test ' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $scratch | Out-Null
$env:RELEASE_TEST_LOG = "$scratch/calls.txt"
$originalPath = $env:PATH
try {
    $workflow = Get-Content -LiteralPath "$root/.github/workflows/release.yml" -Raw
    foreach ($action in @('checkout@v7.0.1', 'setup-node@v7.1.0', 'setup-dotnet@v6.0.0', 'upload-artifact@v7.0.2', 'download-artifact@v8.0.2')) {
        if (-not $workflow.Contains("actions/$action")) { throw "Missing verified Node24 action: $action" }
    }
    if ($workflow -match 'actions/[\w-]+@v4\b') { throw 'Obsolete Node20 action remains.' }
    $code = @'
using System; using System.IO;
class Stub {
 static int Main(string[] args) {
  File.AppendAllText(Environment.GetEnvironmentVariable("RELEASE_TEST_LOG"), String.Join("|",args)+"\n");
  if(args.Length>1 && args[1]=="view") return Environment.GetEnvironmentVariable("RELEASE_EXISTS")=="1" ? 0 : 1;
  return 0;
 }
}
'@
    Add-Type -TypeDefinition $code -OutputAssembly "$scratch/gh.exe" -OutputType ConsoleApplication
    $env:PATH = "$scratch;$originalPath"
    [IO.File]::WriteAllText("$scratch/fixture.zip", "controlled artifact")
    $script = "$root/.github/scripts/Publish-Release.ps1"
    $count = 0
    foreach ($case in @(
        @{event='push'; ref='refs/heads/main'; exists='0'; code=0; calls=0},
        @{event='pull_request'; ref='refs/pull/1/merge'; exists='0'; code=0; calls=0},
        @{event='workflow_dispatch'; ref='refs/tags/v1.0.1.7'; exists='0'; code=0; calls=0},
        @{event='push'; ref='refs/tags/v9.9.9'; exists='0'; code=1; calls=0},
        @{event='push'; ref='refs/tags/v1.0.1.7'; exists='1'; code=0; calls=1},
        @{event='push'; ref='refs/tags/v1.0.1.7'; exists='0'; code=0; calls=2}
    )) {
        [IO.File]::WriteAllText($env:RELEASE_TEST_LOG, '')
        $env:RELEASE_EXISTS = $case.exists
        & powershell -NoProfile -File $script -EventName $case.event -Ref $case.ref -Version 1.0.1.7 -Repository owner/repo -ArtifactDirectory $scratch
        if ($LASTEXITCODE -ne $case.code) { throw "Wrong release decision for $($case.event) $($case.ref): $LASTEXITCODE" }
        $calls = @(Get-Content -LiteralPath $env:RELEASE_TEST_LOG)
        if ($calls.Count -ne $case.calls) { throw "Wrong release calls: $calls" }
        if (($calls -join "`n") -match 'delete|--clobber|edit') { throw 'Release history mutation detected.' }
        if ($case.calls -eq 2 -and $calls[1] -notmatch '^release\|create\|v1.0.1.7\|.*\|--verify-tag\|') { throw 'Missing tag verification.' }
        $count++
    }
    Write-Host "PASS: maintained Node24 action versions and $count controlled main/PR/manual/tag/existing-release cases; no publication performed."
    exit 0
} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }
finally { $env:PATH = $originalPath }
