# Builds Falcon for the board and installs it there over SSH.
#
#   .\deploy\deploy.ps1            update the app (build -> upload -> restart)
#   .\deploy\deploy.ps1 -Setup     first time: also create user, folders, admin password, Tor address
#   .\deploy\deploy.ps1 -Https     also set up HTTPS for the home network (setup-https.sh)
#   .\deploy\deploy.ps1 -Encrypt   also move the data into an encrypted container (asks for
#                                  a disk password - run it in your own terminal)
#   .\deploy\unlock.ps1            after a reboot of an encrypted board: open the data
#
# Needs SSH key login to the board (run .\deploy\setup-ssh-key.ps1 once).
param(
    [string]$Target = 'root@192.168.2.106',
    [string]$Runtime = 'linux-arm64',   # 64-bit board (uname -m = aarch64); 32-bit: linux-arm
    [switch]$Setup,
    [switch]$Https,
    [switch]$Encrypt
)

$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$out = Join-Path $root 'publish'
$tar = Join-Path ([IO.Path]::GetTempPath()) 'falcon.tar.gz'

function Invoke-Native([scriptblock]$cmd, [string]$what) {
    & $cmd
    if ($LASTEXITCODE -ne 0) { throw "$what failed (exit code $LASTEXITCODE)" }
}

Write-Host "== Building for $Runtime" -ForegroundColor Cyan
if (Test-Path $out) { Remove-Item $out -Recurse -Force }
Invoke-Native { dotnet publish (Join-Path $root 'Falcon\Falcon.csproj') -c Release -r $Runtime --self-contained -o $out -p:DebugType=none -v:q -nologo } 'Build'

Write-Host '== Packing' -ForegroundColor Cyan
if (Test-Path $tar) { Remove-Item $tar -Force }
Invoke-Native { tar -czf $tar -C $out . } 'Packing'
'{0:N1} MB' -f ((Get-Item $tar).Length / 1MB) | Write-Host

Write-Host "== Uploading to $Target" -ForegroundColor Cyan
Invoke-Native { ssh $Target 'rm -rf /tmp/falcon-deploy && mkdir -p /tmp/falcon-deploy' } 'Preparing upload folder'
Invoke-Native { scp -q $tar (Join-Path $PSScriptRoot 'falcon.service') (Join-Path $PSScriptRoot 'setup-board.sh') (Join-Path $PSScriptRoot 'install-on-board.sh') (Join-Path $PSScriptRoot 'setup-https.sh') (Join-Path $PSScriptRoot 'setup-encryption.sh') "${Target}:/tmp/falcon-deploy/" } 'Upload'
# Scripts written on Windows may have CRLF line endings - bash needs LF.
Invoke-Native { ssh $Target 'sed -i ''s/\r$//'' /tmp/falcon-deploy/*.sh /tmp/falcon-deploy/falcon.service' } 'Fixing line endings'

if ($Setup) {
    Write-Host '== First-time setup (answer the questions below)' -ForegroundColor Cyan
    Invoke-Native { ssh -t $Target 'bash /tmp/falcon-deploy/setup-board.sh' } 'Setup'
}

if ($Https) {
    Write-Host '== HTTPS for the home network' -ForegroundColor Cyan
    Invoke-Native { ssh $Target 'bash /tmp/falcon-deploy/setup-https.sh' } 'HTTPS setup'
}

Write-Host '== Installing' -ForegroundColor Cyan
if ($Encrypt) {
    # install-on-board.sh deletes the upload folder - keep the encryption script.
    Invoke-Native { ssh $Target 'cp /tmp/falcon-deploy/setup-encryption.sh /root/falcon-setup-encryption.sh' } 'Saving encryption script'
}
Invoke-Native { ssh $Target 'bash /tmp/falcon-deploy/install-on-board.sh' } 'Install'

if ($Encrypt) {
    Write-Host '== Encrypting the data (answer the questions below)' -ForegroundColor Cyan
    Invoke-Native { ssh -t $Target 'bash /root/falcon-setup-encryption.sh && rm -f /root/falcon-setup-encryption.sh' } 'Encryption'
}

Remove-Item $tar -Force -ErrorAction SilentlyContinue
Write-Host '== Done' -ForegroundColor Green
