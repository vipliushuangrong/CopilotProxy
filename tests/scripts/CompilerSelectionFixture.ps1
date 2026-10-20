param([string]$Builder, [string]$Scratch)
$ErrorActionPreference = 'Stop'
try {
    # Execute only the actual selector from the builder; never invoke a fake compiler.
    $text = Get-Content -LiteralPath $Builder -Raw
    $ast = [Management.Automation.Language.Parser]::ParseInput($text, [ref]$null, [ref]$null)
    $assignments = $ast.FindAll({ param($node) $node -is [Management.Automation.Language.AssignmentStatementAst] }, $true)
    $begin = ($assignments | Where-Object { $_.Left.Extent.Text -eq '$compiler' } | Select-Object -First 1).Extent.StartOffset
    $end = ($assignments | Where-Object { $_.Left.Extent.Text -eq '$assemblyInfo' } | Select-Object -First 1).Extent.StartOffset
    if ($end -le $begin) { throw 'Compiler selector boundaries not found.' }
    $selector = [scriptblock]::Create($text.Substring($begin, $end - $begin))
    $env:SystemRoot = Join-Path $Scratch 'Windows fixture'
    $env:PATH = Join-Path $Scratch 'compiler PATH'
    $framework = Join-Path $env:SystemRoot 'Microsoft.NET/Framework/v4.0.30319/csc.exe'
    $framework64 = Join-Path $env:SystemRoot 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
    $pathCompiler = Join-Path $env:PATH 'csc.exe'
    foreach ($candidate in @($framework, $framework64, $pathCompiler)) {
        New-Item -ItemType Directory -Path (Split-Path $candidate) -Force | Out-Null
    }
    foreach ($candidate in @($framework, $framework64, $pathCompiler)) {
        [IO.File]::WriteAllText($candidate, 'non-executable compiler selection fixture')
        . $selector
        if ([IO.Path]::GetFullPath($compilerPath) -ne [IO.Path]::GetFullPath($candidate)) {
            throw "Expected compiler $candidate; got $compilerPath"
        }
        Write-Host "PASS: selected existing $candidate"
    }
    # Files become directories to prove existence alone is insufficient.
    foreach ($candidate in @($framework, $framework64, $pathCompiler)) {
        Remove-Item -LiteralPath $candidate
        New-Item -ItemType Directory -Path $candidate | Out-Null
    }
    $missingRejected = $false
    try { . $selector } catch { $missingRejected = $true }
    if (-not $missingRejected) { throw 'Missing executable compiler must fail explicitly.' }
    Write-Host 'PASS: missing executable compiler rejected'
    exit 0
} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }
