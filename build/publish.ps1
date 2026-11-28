# Builds ready-to-install Falcon packages on Windows (the same as build/publish.sh on Linux).
#
#   .\build\publish.ps1                         all platforms: linux-x64, linux-arm64, win-x64
#   .\build\publish.ps1 -Runtime win-x64        only one
#   .\build\publish.ps1 -Version 1.2.0          version in the file names (default: from git)
#
# Result in artifacts\: falcon-<version>-<platform>.tar.gz (Linux) / .zip (Windows).
param(
    [string[]]$Runtime = @('linux-x64', 'linux-arm64', 'win-x64'),
    [string]$Version = ''
)
$ErrorActionPreference = 'Stop'

$root = Split-Path $PSScriptRoot -Parent
if (-not $Version) {
    $Version = (git -C $root describe --tags --always 2>$null)
    if (-not $Version) { $Version = 'dev' }
}
$Version = $Version.TrimStart('v')
$numeric = if ($Version -match '^\d+(\.\d+){0,3}') { $Matches[0] } else { '0.0.0' }

$out = Join-Path $root 'artifacts'
New-Item -ItemType Directory -Force $out | Out-Null

foreach ($rid in $Runtime) {
    $name = "falcon-$Version-$rid"
    $stage = Join-Path $out $name
    Write-Host "== $name"
    if (Test-Path $stage) { Remove-Item -Recurse -Force $stage }
    New-Item -ItemType Directory $stage | Out-Null

    dotnet publish (Join-Path $root 'Falcon\Falcon.csproj') -c Release -r $rid --self-contained `
        -o (Join-Path $stage 'app') -p:DebugType=none -p:Version=$numeric -p:InformationalVersion=$Version -nologo -v:q
    if ($LASTEXITCODE -ne 0) { throw "Build for $rid failed" }

    if ($rid -like 'win-*') {
        Copy-Item (Join-Path $root 'deploy\windows\install.ps1') $stage
        $zip = Join-Path $out "$name.zip"
        if (Test-Path $zip) { Remove-Item $zip }
        Compress-Archive -Path $stage -DestinationPath $zip
    } else {
        Copy-Item (Join-Path $root 'deploy\linux\install.sh'), (Join-Path $root 'deploy\linux\falcon'), (Join-Path $root 'deploy\linux\falcon-cleanup.sh'), (Join-Path $root 'deploy\setup-https.sh') $stage
        # tar from Windows keeps no Unix rights; install.sh sets them on the target.
        tar -czf (Join-Path $out "$name.tar.gz") -C $out $name
        if ($LASTEXITCODE -ne 0) { throw "Packing $rid failed" }
    }
    Remove-Item -Recurse -Force $stage
}

Get-ChildItem $out | Format-Table Name, @{ n = 'MB'; e = { [math]::Round($_.Length / 1MB, 1) } }
