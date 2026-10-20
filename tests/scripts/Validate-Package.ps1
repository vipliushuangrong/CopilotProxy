param([switch]$Baseline)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path "$PSScriptRoot/../..").Path
$scratch = Join-Path $env:TEMP ('Snet package validation ' + [Guid]::NewGuid().ToString('N'))
$sentinel = 'SNET_FAKE_SECRET_MUST_NEVER_SHIP_8'
try {
    New-Item -ItemType Directory -Path "$scratch/src/script" -Force | Out-Null
    foreach ($file in Get-ChildItem -LiteralPath "$root/src" -Recurse -File -Force) {
        $relative = $file.FullName.Substring("$root/src".Length + 1)
        if ($relative -match '(^|\\)(bin|obj|node_modules|\.dist|\.cache|\.build-[^\\]+)(\\|$)' -or
            $file.Name -eq '.env' -or ($file.Name -like '.env.*' -and $file.Name -ne '.env.example')) { continue }
        $target = Join-Path "$scratch/src" $relative
        New-Item -ItemType Directory -Path (Split-Path $target) -Force | Out-Null
        Copy-Item -LiteralPath $file.FullName -Destination $target
    }
    Copy-Item -LiteralPath "$root/README.md" -Destination $scratch
    if ($Baseline) {
        $old = & git -C $root show HEAD:src/Snet.CopilotProxy.csproj
        if ($LASTEXITCODE -ne 0) { throw 'Unable to read baseline project.' }
        # Isolate the old content contract from the newly added standalone launcher.
        $old = ($old -join "`n").Replace('</Project>', '<ItemGroup><Compile Remove="script\Launcher.cs" /></ItemGroup></Project>')
        [IO.File]::WriteAllText("$scratch/src/Snet.CopilotProxy.csproj", $old)
    }
    Push-Location "$scratch/src/script"
    try {
        & npm.cmd ci --omit=dev --ignore-scripts --no-audit --no-fund --registry=https://registry.npmjs.org
        if ($LASTEXITCODE -ne 0) { throw 'npm ci failed.' }
    } finally { Pop-Location }
    foreach ($relative in @('.env', '.env.local', '.cache/secret.txt', '.dist/.env', '.dist/secret.txt', 'src/.cache/secret.txt')) {
        $file = Join-Path "$scratch/src/script" $relative
        New-Item -ItemType Directory -Path (Split-Path $file) -Force | Out-Null
        [IO.File]::WriteAllText($file, $sentinel)
    }
    & dotnet publish "$scratch/src/Snet.CopilotProxy.csproj" -c Release -m:1 -p:UseSharedCompilation=false -o "$scratch/publish" --nologo
    if ($LASTEXITCODE -ne 0) { throw 'Publish failed.' }
    foreach ($file in Get-ChildItem -LiteralPath "$scratch/publish" -Recurse -File -Force) {
        if ([Text.Encoding]::UTF8.GetString([IO.File]::ReadAllBytes($file.FullName)).Contains($sentinel)) {
            throw "Secret sentinel leaked to publish: $($file.FullName)"
        }
    }
    foreach ($required in @('script/src/server.js', 'script/src/version.js', 'script/.version',
        'script/node_modules/hono/package.json', 'script/node_modules/@hono/node-server/package.json')) {
        if (-not (Test-Path -LiteralPath "$scratch/publish/$required")) { throw "Missing package dependency: $required" }
    }
    [xml]$project = Get-Content -LiteralPath "$scratch/src/Snet.CopilotProxy.csproj"
    if ((Get-Content -LiteralPath "$scratch/publish/script/.version" -Raw).Trim() -ne $project.Project.PropertyGroup.Version) { throw 'Published version mismatch.' }
    Compress-Archive -Path "$scratch/publish/*" -DestinationPath "$scratch/package.zip"
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $zip = [IO.Compression.ZipFile]::OpenRead("$scratch/package.zip")
    try {
        foreach ($entry in $zip.Entries) {
            $stream = $entry.Open()
            $buffer = New-Object IO.MemoryStream
            try {
                $stream.CopyTo($buffer)
                if ([Text.Encoding]::UTF8.GetString($buffer.ToArray()).Contains($sentinel)) { throw "Secret sentinel leaked to archive: $($entry.FullName)" }
            } finally { $stream.Dispose(); $buffer.Dispose() }
        }
    } finally { $zip.Dispose() }
    Write-Host "PASS: actual publish and archive exclude all six secret sentinels; dependencies and project version present."
    Write-Host "Package evidence: $scratch"
    exit 0
} catch { [Console]::Error.WriteLine($_.Exception.Message); Write-Host "Package evidence: $scratch"; exit 1 }
