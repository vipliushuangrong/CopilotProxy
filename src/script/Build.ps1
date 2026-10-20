param([ValidateSet('auto', 'node', 'bun')][string]$Runtime = 'auto')
$ErrorActionPreference = 'Stop'
$stage = Join-Path $PSScriptRoot ('.build-' + [Guid]::NewGuid().ToString('N'))
$preserveStage = $false
function Invoke-Checked([string]$Command, [string[]]$Arguments) {
    & $Command @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Command failed (exit $LASTEXITCODE)" }
}
try {
    if ($Runtime -eq 'auto') {
        if (Get-Command bun.exe -ErrorAction SilentlyContinue) { $Runtime = 'bun' }
        elseif (Get-Command node.exe -ErrorAction SilentlyContinue) { $Runtime = 'node' }
        else { throw 'Neither Bun nor Node.js found in PATH.' }
    }
    $runtimeExe = (Get-Command "$Runtime.exe" -ErrorAction Stop).Source
    $project = Join-Path $PSScriptRoot '../Snet.CopilotProxy.csproj'
    if (Test-Path -LiteralPath $project) {
        [xml]$xml = Get-Content -LiteralPath $project
        $version = [string]$xml.Project.PropertyGroup.Version
    } else { $version = (Get-Content -LiteralPath "$PSScriptRoot/.version" -Raw).Trim() }
    if ($version -notmatch '^\d+\.\d+\.\d+(\.\d+)?$') { throw 'Invalid project version.' }
    New-Item -ItemType Directory -Path "$stage/src" -Force | Out-Null
    Copy-Item -Path "$PSScriptRoot/src/*.js" -Destination "$stage/src"
    Copy-Item -LiteralPath "$PSScriptRoot/package.json","$PSScriptRoot/package-lock.json","$PSScriptRoot/.env.example" -Destination $stage
    [IO.File]::WriteAllText("$stage/.version", $version)
    [IO.File]::WriteAllText("$stage/src/version.js", "export const VERSION = `"$version`";`n")
    Push-Location $stage
    try {
        if ($Runtime -eq 'node') {
            Invoke-Checked 'npm.cmd' @('ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--registry=https://registry.npmjs.org')
            Copy-Item -LiteralPath $runtimeExe -Destination "$stage/node.exe"
        } else {
            Invoke-Checked $runtimeExe @('install', '--production', '--ignore-scripts', '--registry=https://registry.npmjs.org')
            Invoke-Checked $runtimeExe @('build', '--compile', '--target=bun-windows-x64', '--env=disable', 'src/server.js', '--outfile', 'snet.exe')
        }
        $compiler = Get-Command csc.exe -ErrorAction SilentlyContinue
        $compilerPath = @($compiler.Source,
            "$env:SystemRoot/Microsoft.NET/Framework64/v4.0.30319/csc.exe",
            "$env:SystemRoot/Microsoft.NET/Framework/v4.0.30319/csc.exe") |
            Where-Object { $_ -and (Test-Path -LiteralPath $_ -PathType Leaf) } | Select-Object -First 1
        if (-not $compilerPath) { throw 'No C# compiler found in PATH or .NET Framework directories.' }
        $assemblyInfo = "[assembly: System.Reflection.AssemblyVersion(`"$version`")]"
        [IO.File]::WriteAllText("$stage/Version.cs", $assemblyInfo)
        Invoke-Checked $compilerPath @('/nologo', '/target:exe', '/platform:anycpu', '/r:System.ServiceProcess.dll', '/out:service.exe',
            [IO.Path]::GetFullPath("$PSScriptRoot/Launcher.cs"), [IO.Path]::GetFullPath("$stage/Version.cs"))
        if (-not (Test-Path -LiteralPath "$stage/service.exe")) { throw 'Compiler produced no launcher.' }
        $assembly = [Reflection.AssemblyName]::GetAssemblyName("$stage/service.exe")
        if ($assembly.Version.ToString() -ne ([Version]$version).ToString()) { throw 'Launcher version mismatch.' }
        [IO.File]::WriteAllText("$stage/start.cmd", "@echo off`r`n`"%~dp0service.exe`" %*`r`nexit /b %errorlevel%`r`n")
        [IO.File]::WriteAllText("$stage/runtime.txt", $Runtime)
    } finally { Pop-Location }
    # Only build products enter the distribution. Configuration is created by the user.
    $output = Join-Path $PSScriptRoot '.dist'
    New-Item -ItemType Directory -Path $output -Force | Out-Null
    $files = @('service.exe', 'start.cmd', '.version', '.env.example', 'runtime.txt')
    if ($Runtime -eq 'node') { $files += @('node.exe', 'src', 'package.json', 'package-lock.json', 'node_modules') }
    else { $files += 'snet.exe' }
    $manifestFiles = @()
    foreach ($name in $files) {
        $item = Get-Item -LiteralPath (Join-Path $stage $name) -Force
        $entries = if ($item.PSIsContainer) { Get-ChildItem -LiteralPath $item.FullName -File -Recurse -Force } else { @($item) }
        foreach ($entry in $entries) {
            $relative = $entry.FullName.Substring($stage.Length + 1).Replace('\', '/')
            $manifestFiles += @{ path = $relative; sha256 = (Get-FileHash -LiteralPath $entry.FullName -Algorithm SHA256).Hash.ToLowerInvariant() }
        }
    }
    $manifest = @{ version = $version; runtime = $Runtime; files = $manifestFiles } | ConvertTo-Json -Depth 4
    [IO.File]::WriteAllText("$stage/distribution.json", $manifest)
    # Keep originals until every replacement succeeds; install the owner entry last.
    $backup = Join-Path $stage 'previous'
    New-Item -ItemType Directory -Path $backup | Out-Null
    $changed = [Collections.Generic.List[string]]::new()
    try {
        foreach ($name in @($files | Where-Object { $_ -ne 'service.exe' }) + @('distribution.json', 'service.exe')) {
            $destination = [IO.Path]::GetFullPath((Join-Path $output $name))
            if (-not $destination.StartsWith([IO.Path]::GetFullPath($output) + [IO.Path]::DirectorySeparatorChar)) { throw 'Unsafe output path.' }
            if (Test-Path -LiteralPath $destination) {
                Move-Item -LiteralPath $destination -Destination (Join-Path $backup $name)
            }
            $changed.Add($name)
            Copy-Item -LiteralPath (Join-Path $stage $name) -Destination $output -Recurse -Force
        }
    } catch {
        $installError = $_
        $failedName = $name
        for ($i = $changed.Count - 1; $i -ge 0; $i--) {
            $name = $changed[$i]
            $destination = [IO.Path]::GetFullPath((Join-Path $output $name))
            try {
                if (-not $destination.StartsWith([IO.Path]::GetFullPath($output) + [IO.Path]::DirectorySeparatorChar)) { throw 'Unsafe rollback path.' }
                if (Test-Path -LiteralPath $destination) { Remove-Item -LiteralPath $destination -Recurse -Force }
                if (Test-Path -LiteralPath (Join-Path $backup $name)) {
                    Move-Item -LiteralPath (Join-Path $backup $name) -Destination $destination
                }
            } catch {
                $preserveStage = $true
                [Console]::Error.WriteLine("[ERROR] Rollback failed for $name. Recovery files retained at $backup : " + $_.Exception.Message)
            }
        }
        throw "Failed to install ${failedName}: $($installError.Exception.Message)"
    }
    Write-Host "[INFO] Built $Runtime $version at $output"
    exit 0
} catch {
    [Console]::Error.WriteLine("[ERROR] " + $_.Exception.Message)
    exit 1
} finally {
    $resolvedStage = [IO.Path]::GetFullPath($stage)
    if (-not $preserveStage -and $resolvedStage.StartsWith([IO.Path]::GetFullPath($PSScriptRoot) + [IO.Path]::DirectorySeparatorChar) -and (Split-Path $resolvedStage -Leaf) -like '.build-*') {
        if (Test-Path -LiteralPath $resolvedStage) { Remove-Item -LiteralPath $resolvedStage -Recurse -Force }
    }
}
